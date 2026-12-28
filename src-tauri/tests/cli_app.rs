//! 独立测试进程使用临时用户目录、真实 CLI 和无窗口桌面运行时，不访问用户实例。
#![cfg(windows)]
use myterminal::{agent_bridge as bridge, models::ConnectionProfile, state::AppState};
use serde_json::{json, Value};
use std::{
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use tauri::Manager;

fn run(state: &AppState, args: &[&str], approve: Option<bool>) -> Value {
    run_input(state, args, approve, None)
}

fn run_input(state: &AppState, args: &[&str], approve: Option<bool>, input: Option<&str>) -> Value {
    use std::io::Write;
    let mut child = Command::new(env!("CARGO_BIN_EXE_myterminal-cli"))
        .arg("app")
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    if let Some(raw) = input {
        child
            .stdin
            .take()
            .unwrap()
            .write_all(raw.as_bytes())
            .unwrap();
    }
    let start = Instant::now();
    let mut handled = false;
    let runtime = &state.agent_bridge;
    while child.try_wait().unwrap().is_none() {
        if start.elapsed() > Duration::from_secs(12) {
            let _ = child.kill();
            let _ = child.wait();
            panic!("CLI timeout: {args:?}");
        }
        for request in bridge::list_requests(runtime).unwrap() {
            assert!(!serde_json::to_string(&request)
                .unwrap()
                .contains("fixture-private"));
            if request.status != "pending" {
                continue;
            }
            assert_eq!(request.kind, "app_config");
            assert!(!handled);
            handled = true;
            if approve.expect("unexpected approval") {
                let settings = state.storage.load_settings(&state.crypto).unwrap();
                bridge::approve_request(
                    runtime,
                    &state.storage,
                    &state.crypto,
                    &settings.agent_bridge,
                    &request.id,
                    None,
                )
                .unwrap();
            } else {
                bridge::reject_request(runtime, &request.id, None).unwrap();
            }
        }
        thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(handled, approve.is_some());
    let output = child.wait_with_output().unwrap();
    let body = String::from_utf8(output.stdout).unwrap();
    assert!(!body.contains("fixture-private"));
    assert!(output.stderr.is_empty());
    assert_eq!(
        output.status.success(),
        approve != Some(false),
        "{args:?}: {body}"
    );
    serde_json::from_str(&body).unwrap()
}

#[test]
fn isolated_desktop_approves_cli_changes_and_never_returns_credentials() {
    let root = tempfile::tempdir().unwrap();
    std::env::set_var("MYTERMINAL_DATA_DIR", root.path());
    std::env::set_var("APPDATA", root.path());
    std::env::remove_var("MYTERMINAL_BRIDGE_SELECTION");
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    let app = tauri::Builder::default()
        .any_thread()
        .manage(AppState::new().unwrap())
        .build(context)
        .unwrap();
    let state = app.state::<AppState>();
    let mut settings = state.storage.load_settings(&state.crypto).unwrap();
    settings.agent_bridge.auto_execute = true;
    settings.webdav.password = "fixture-private".into();
    state
        .storage
        .save_settings(&settings, &state.crypto)
        .unwrap();
    let profile:ConnectionProfile=serde_json::from_value(json!({"id":"source","name":"dev","host":"localhost","username":"demo","password":"fixture-private"})).unwrap();
    state
        .storage
        .save_connections(&[profile], &state.crypto)
        .unwrap();
    bridge::set_app_handle(&state.agent_bridge, app.handle().clone()).unwrap();
    bridge::start_server(
        &state.agent_bridge,
        &state.storage,
        &state.crypto,
        &settings.agent_bridge,
    )
    .unwrap();

    let read = |args: &[&str]| run(&state, args, None);
    let write = |args: &[&str]| run(&state, args, Some(true));
    let edit = ["settings", "set", r#"{"shellFontSize":19}"#];
    run(&state, &edit, Some(false));
    assert_ne!(
        read(&["settings", "get", "shellFontSize"])["shellFontSize"],
        19
    );
    write(&edit);
    assert_eq!(
        read(&["settings", "get", "shellFontSize"]),
        json!({"shellFontSize":19})
    );
    assert_eq!(
        state
            .storage
            .load_settings(&state.crypto)
            .unwrap()
            .webdav
            .password,
        "fixture-private"
    );
    assert_eq!(read(&["connection", "list", "DEV"])[0]["id"], "source");
    let conn = write(&[
        "connection",
        "add",
        r#"{"name":"copy","host":"127.0.0.1","username":"demo","credentialFrom":"source"}"#,
    ]);
    let id = conn["id"].as_str().unwrap();
    assert_eq!(
        state.storage.load_connections(&state.crypto).unwrap()[0].password,
        "fixture-private"
    );
    write(&["connection", "set", id, r#"{"groupPath":"test"}"#]);
    let tunnel=write(&["tunnel","add",&json!({"connectionId":id,"name":"demo","localPort":15432,"remoteHost":"localhost","remotePort":5432}).to_string()]);
    let tid = tunnel["id"].as_str().unwrap();
    write(&["tunnel", "set", tid, r#"{"localPort":15433}"#]);
    assert_eq!(
        read(&["tunnel", "get", tid, "localPort"])["localPort"],
        15433
    );
    write(&["tunnel", "delete", tid]);
    write(&["connection", "delete", id]);
    let shell = write(&["shell", "add", r#"{"name":"demo","command":"cmd.exe"}"#]);
    write(&[
        "local",
        "set",
        &json!({"defaultShellId":shell["id"]}).to_string(),
    ]);
    write(&[
        "shell",
        "set",
        shell["id"].as_str().unwrap(),
        r#"{"enabled":false}"#,
    ]);
    assert_eq!(read(&["local", "get"])["defaultShellId"], "");
    // 其余资源使用同一套审批，检验嵌套配置不会覆盖其它设置。
    write(&["bridge", "set", r#"{"defaultTimeoutSec":75}"#]);
    write(&["sync", "set", r#"{"maxBackups":12}"#]);
    assert_eq!(
        read(&["bridge", "get", "defaultTimeoutSec"])["defaultTimeoutSec"],
        75
    );
    assert_eq!(read(&["sync", "get", "maxBackups"])["maxBackups"], 12);
    assert_eq!(
        read(&["settings", "get", "shellFontSize"])["shellFontSize"],
        19
    );
    for (resource, body) in [
        ("favorite", r#"{"command":"echo demo","remark":"测试"}"#),
        ("preset", r#"{"name":"demo","command":"echo demo"}"#),
        ("profile", r#"{"title":"demo","cwd":"C:/"}"#),
    ] {
        let item = write(&[resource, "add", body]);
        let id = item["id"].as_str().unwrap();
        let result = read(&[resource, "get", id]);
        assert_eq!(result["id"], id);
        assert!(result.get("command").is_none());
        write(&[resource, "delete", id]);
    }
    // 模拟桌面保存，验证同一 Broker 无需重启即可双向切换，且 SSH 策略始终独立。
    // 同批导入独立密码和复用的跳板，拒绝时整个连接文件保持原样。
    let import = ["connection", "import", "--stdin"];
    let mut rows: Vec<_> = (1..=12)
        .map(|i| {
            json!({
                "name":format!("node-{i}"),"host":format!("node-{i}.test"),"port":2026,
                "username":"root","password":format!(" fixture-private-{i} 密码 "),
                "groupPath":"测试/内网","jumpVia":["source"]
            })
        })
        .collect();
    rows.push(
        json!({"name":"windows","host":"win.test","protocol":"rdp","port":40046,
        "username":"Administrator","password":"fixture-private-rdp"}),
    );
    let raw = serde_json::to_string(&rows).unwrap();
    let file = state.storage.connections_file_path();
    let original = std::fs::read(&file).unwrap();
    run_input(&state, &import, Some(false), Some(&raw));
    assert_eq!(std::fs::read(&file).unwrap(), original);
    let result = run_input(&state, &import, Some(true), Some(&raw));
    let ids = result["ids"].as_array().unwrap();
    assert_eq!(ids.len(), 13);
    let saved = state.storage.load_connections(&state.crypto).unwrap();
    assert_eq!(saved.len(), 14);
    assert_eq!(saved[13].id, "source");
    for (i, row) in saved[..13].iter().enumerate() {
        assert_eq!(row.id, ids[i]);
        assert!(row.password == rows[i]["password"]);
        if i < 12 {
            assert_eq!(row.jump_hosts.len(), 1);
            assert!(row.jump_hosts[0].password == "fixture-private");
            assert_eq!(row.group_path.as_deref(), Some("测试/内网"));
        } else {
            assert_eq!(row.protocol, "rdp");
            assert_eq!(row.port, 40046);
            assert!(row.jump_hosts.is_empty());
        }
    }
    assert!(!std::fs::read_to_string(&file)
        .unwrap()
        .contains("fixture-private"));
    read(&["connection", "get", &saved[0].id]);
    let set_policy = |enabled| {
        let mut current = state.storage.load_settings(&state.crypto).unwrap();
        current.agent_bridge.auto_execute = false;
        current.agent_bridge.cli_config_auto_execute = enabled;
        myterminal::commands::save_app_settings(app.handle().clone(), state.clone(), current)
            .unwrap();
        let policy = read(&["bridge", "get", "cliConfigAutoExecute,autoExecute"]);
        assert_eq!(
            policy,
            json!({"cliConfigAutoExecute":enabled,"autoExecute":false})
        );
    };
    set_policy(true);
    let before = bridge::list_requests(&state.agent_bridge).unwrap().len();
    let automatic = r#"[{"name":"auto","host":"auto.test","username":"test","password":"fixture-private-auto"}]"#;
    let imported = run_input(&state, &import, None, Some(automatic));
    assert_eq!(imported["ids"].as_array().unwrap().len(), 1);
    run(
        &state,
        &["settings", "set", r#"{"shellFontSize":20}"#],
        None,
    );
    run(
        &state,
        &["connection", "set", "source", r#"{"name":"automatic"}"#],
        None,
    );
    assert_eq!(
        read(&["connection", "get", "source", "name"])["name"],
        "automatic"
    );
    assert_eq!(
        bridge::list_requests(&state.agent_bridge).unwrap().len(),
        before
    );
    set_policy(false);
    run(&state, &edit, Some(false));
    assert_eq!(
        read(&["settings", "get", "shellFontSize"])["shellFontSize"],
        20
    );
    // CLI 申请开启时按变更前的策略审批，拒绝不生效，主动关闭后下一次写入恢复审批。
    let enable = ["bridge", "set", r#"{"cliConfigAutoExecute":true}"#];
    let disable = ["bridge", "set", r#"{"cliConfigAutoExecute":false}"#];
    let policy = || read(&["bridge", "get", "cliConfigAutoExecute,autoExecute"]);
    run(&state, &enable, Some(false));
    assert_eq!(policy()["cliConfigAutoExecute"], false);
    write(&enable);
    assert_eq!(
        policy(),
        json!({"cliConfigAutoExecute":true,"autoExecute":false})
    );
    run(&state, &edit, None);
    assert_eq!(
        read(&["settings", "get", "shellFontSize"])["shellFontSize"],
        19
    );
    run(&state, &disable, None);
    assert_eq!(policy()["cliConfigAutoExecute"], false);
    run(&state, &enable, Some(false));
    assert_eq!(policy()["cliConfigAutoExecute"], false);
    bridge::stop_server(&state.agent_bridge, &state.storage).unwrap();
}
