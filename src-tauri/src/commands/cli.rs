//! CLI 接入使用随应用更新的可执行文件。MCP 长驻进程仍使用独立的指纹副本。
pub mod cc_switch;
pub mod mcp;
mod ownership;

use crate::{
    agent_bridge::{resolve_cli_executable, resolve_durable_mcp_cli_executable},
    crypto::CryptoService,
    error::AppError,
    state::AppState,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::Manager;

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SkillTarget {
    Codex,
    Claude,
    Antigravity,
    Agents,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SkillAction {
    Inspect,
    Install,
    Update,
    Uninstall,
    /// 仅限启动任务，禁止由 WebView 发起。永不安装、删除或接管旧配置。
    #[serde(skip)]
    Refresh,
}

// 同一进程内串行处理启动检查和设置页操作，避免读取到更新中的文件。
static SETUP_LOCK: Mutex<()> = Mutex::new(());

/// tauri dev --release 也可能关闭调试断言，必须同时核对打包模式和应用标识。
fn can_refresh(debug: bool, dev: bool, identifier: &str) -> bool {
    !debug && !dev && identifier == "com.myterminal.app"
}

/// 正式版沿用既有凭据格式。即使开发版显式共用正式版的本机密钥，也不能互相接管。
fn scoped_digest(digest: String) -> String {
    if cfg!(debug_assertions) || tauri::is_dev() {
        format!("dev:{digest}")
    } else {
        digest
    }
}

/// 旧开发版没有独立标记，只在原配置明确指向开发环境时兼容旧凭据。
fn matches_digest(saved: &str, expected: &str, legacy_dev: bool) -> bool {
    saved == expected || (legacy_dev && expected.strip_prefix("dev:") == Some(saved))
}

/// 单实例初始化完成后仅正式版扫描一次。后台执行，不依赖打开设置页或启用 Bridge。
pub fn refresh_on_startup(app: &tauri::AppHandle) {
    if !can_refresh(
        cfg!(debug_assertions),
        tauri::is_dev(),
        &app.config().identifier,
    ) {
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (Ok(home), Some(cli)) = (handle.path().home_dir(), resolve_cli_executable()) else {
            return;
        };
        if !cli.is_file() || !cli.is_absolute() {
            return;
        }
        let state = handle.state::<AppState>();
        // MCP 长驻进程只能自动切到稳定副本，复制失败时保留原配置。
        let runtime = resolve_durable_mcp_cli_executable().filter(|path| path != &cli);
        refresh_clients(
            &home,
            &cli,
            runtime.as_deref(),
            state.storage.data_dir_path(),
            &state.crypto,
        );
    });
}

/// 单个客户端配置损坏或被占用时跳过，不影响其余客户端。设置页仍可手动重试。
fn refresh_clients(
    home: &Path,
    cli: &Path,
    runtime: Option<&Path>,
    data: &Path,
    crypto: &CryptoService,
) {
    use SkillTarget::*;
    for target in [Codex, Claude, Antigravity, Agents] {
        let _guard = SETUP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        if setup(
            home.to_owned(),
            target,
            Some(cli.to_string_lossy().into_owned()),
            SkillAction::Refresh,
            crypto,
        )
        .is_err()
        {
            eprintln!("Skipping Skill refresh for {target:?}");
        }
        if let Some(runtime) = runtime.filter(|_| !matches!(target, Agents)) {
            if mcp::refresh(home, target, runtime, data, crypto).is_err() {
                eprintln!("Skipping MCP refresh for {target:?}");
            }
        }
    }
    // 先让直接安装按原凭据更新，再独立处理 CC Switch 的本地来源和副本。
    let _guard = SETUP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if cc_switch::refresh_skill(home, &cli.to_string_lossy(), crypto).is_err() {
        eprintln!("Skipping CC Switch Skill refresh");
    }
    if let Some(runtime) = runtime {
        if mcp::refresh_cc(home, runtime, data).is_err() {
            eprintln!("Skipping CC Switch MCP refresh");
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliSetup {
    executable: Option<String>,
    path: String,
    installed: bool,
    outdated: bool,
    conflict: bool,
    content: String,
}

/// 状态检查、安装与 CC Switch 副本比对共用客户端路径。
fn skill_path(home: &Path, target: SkillTarget) -> (PathBuf, usize) {
    let root = match target {
        SkillTarget::Codex => std::env::var_os("CODEX_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .unwrap_or_else(|| home.join(".codex")),
        SkillTarget::Claude => home.join(".claude"),
        SkillTarget::Antigravity => home.join(".gemini"),
        SkillTarget::Agents => home.join(".agents"),
    };
    // Antigravity 的 App、CLI 和 IDE 共用 config/skills，其他目标沿用原目录。
    let mut path = root.clone();
    if matches!(target, SkillTarget::Antigravity) {
        path.push("config");
    }
    path.extend(["skills", "myterminal", "SKILL.md"]);
    // 从安装根目录到文件父目录逐层记录归属，不能越过客户端根目录。
    let depth = path.components().count() - root.components().count();
    (path, depth)
}

fn template(executable: Option<&str>) -> String {
    include_str!("../../../skills/myterminal/SKILL.md").replace(
        "`myterminal-cli`",
        &format!("`{}`", executable.unwrap_or("myterminal-cli")),
    )
}

/// 仅在内置客户端目录下创建文件，既有同名 Skill 即使内容不同也不覆盖。
fn setup(
    home: PathBuf,
    target: SkillTarget,
    executable: Option<String>,
    action: SkillAction,
    crypto: &CryptoService,
) -> Result<CliSetup, AppError> {
    let (path, depth) = skill_path(&home, target);
    let content = template(executable.as_deref());
    match action {
        SkillAction::Refresh | SkillAction::Inspect => {}
        SkillAction::Install => {
            if executable.is_none() {
                return Err(AppError::NotFound("myterminal-cli".into()));
            }
            ownership::install(&path, depth, &content, crypto)?;
        }
        SkillAction::Update | SkillAction::Uninstall => {
            let update = matches!(action, SkillAction::Update);
            if update && executable.is_none() {
                return Err(AppError::NotFound("myterminal-cli".into()));
            }
            if ownership::verify(&path, depth, crypto, &content, action)?.is_none() {
                return Err(AppError::Validation(
                    "Skill changed or not owned by MyTerminal".into(),
                ));
            }
        }
    }
    // 不跟随已有链接。校验失败时只展示冲突，不提供删除或覆盖入口。
    let exists = match fs::symlink_metadata(&path) {
        Ok(_) => true,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(e.into()),
    };
    let mut verified = if exists {
        ownership::verify(&path, depth, crypto, &content, SkillAction::Inspect)
            .ok()
            .flatten()
    } else {
        None
    };
    // 未安装、未变更或归属不明时不申请写权限。真正写入时再通过同一文件句柄复核。
    if matches!(action, SkillAction::Refresh) && executable.is_some() && verified == Some(false) {
        verified = ownership::verify(&path, depth, crypto, &content, SkillAction::Update)?;
    }
    let installed = verified.is_some();
    Ok(CliSetup {
        executable,
        path: path.to_string_lossy().into_owned(),
        installed,
        outdated: verified == Some(false),
        conflict: exists && !installed,
        content,
    })
}

/// 客户端仅指定安装目标，不接受前端传入的文件路径和正文。
#[tauri::command]
pub fn cli_setup(
    app: tauri::AppHandle,
    target: SkillTarget,
    action: SkillAction,
    state: tauri::State<'_, AppState>,
) -> Result<CliSetup, String> {
    let _guard = SETUP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let home = app.path().home_dir().map_err(|e| e.to_string())?;
    setup(
        home,
        target,
        resolve_cli_executable().map(|p| p.to_string_lossy().into_owned()),
        action,
        &state.crypto,
    )
    .map_err(String::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use SkillAction::*;

    #[test]
    fn development_and_release_receipts_are_separate_even_with_a_shared_key() {
        assert!(!matches_digest("digest", "dev:digest", false));
        assert!(!matches_digest("dev:digest", "digest", true));
        assert!(matches_digest("digest", "dev:digest", true));
        assert!(!matches_digest("other", "dev:digest", true));
        assert!(matches_digest("digest", "digest", false));
    }

    #[test]
    fn only_packaged_production_can_start_the_refresh_task() {
        assert!(can_refresh(false, false, "com.myterminal.app"));
        assert!(!can_refresh(true, false, "com.myterminal.app"));
        assert!(!can_refresh(false, true, "com.myterminal.app"));
        assert!(!can_refresh(false, false, "com.myterminal.app.dev"));
        assert!(serde_json::from_str::<SkillAction>(r#""refresh""#).is_err());
    }

    #[test]
    fn refresh_skips_missing_modified_and_unowned_skills() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let key = CryptoService::new(home.join("key")).unwrap();
        let other = CryptoService::new(home.join("other")).unwrap();
        for target in [
            SkillTarget::Claude,
            SkillTarget::Antigravity,
            SkillTarget::Agents,
        ] {
            let run = |action, bin: &str, crypto: &CryptoService| {
                setup(home.to_owned(), target, Some(bin.into()), action, crypto).unwrap()
            };
            let path = PathBuf::from(run(Refresh, "new", &key).path);
            assert!(!path.exists());
            run(Install, "old", &key);
            let old = fs::read(&path).unwrap();
            assert!(run(Refresh, "new", &other).conflict);
            assert_eq!(fs::read(&path).unwrap(), old);
            assert!(run(Refresh, "new", &key).installed);
            let current = fs::read_to_string(&path).unwrap();
            assert!(current.contains("`new`"));
            run(Refresh, "new", &key);
            assert_eq!(fs::read_to_string(&path).unwrap(), current);
            fs::write(&path, "edited").unwrap();
            assert!(run(Refresh, "next", &key).conflict);
            assert_eq!(fs::read_to_string(path).unwrap(), "edited");
        }
    }

    #[test]
    fn antigravity_uses_global_config_and_preserves_existing_directories() {
        let home = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let crypto = CryptoService::new(home.join("key")).unwrap();
        let run = |action| {
            setup(
                home.clone(),
                SkillTarget::Antigravity,
                Some("mt".into()),
                action,
                &crypto,
            )
        };
        let config = home.join(".gemini/config");
        let path = config.join("skills/myterminal/SKILL.md");
        assert_eq!(PathBuf::from(run(Inspect).unwrap().path), path);
        assert!(!home.join(".gemini").exists());
        assert!(run(Install).unwrap().installed);
        run(Uninstall).unwrap();
        assert!(!home.join(".gemini").exists());

        fs::create_dir_all(&config).unwrap();
        run(Install).unwrap();
        run(Uninstall).unwrap();
        assert!(config.is_dir());
        assert!(!config.join("skills").exists());
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn skill_uses_local_binary_and_preserves_custom_content() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let crypto = CryptoService::new(root.join("key")).unwrap();
        let base = root;
        let root = base.join(".agents");
        let run = |action| {
            setup(
                base.clone(),
                SkillTarget::Agents,
                Some("C:/工具 软件/myterminal-cli.exe".into()),
                action,
                &crypto,
            )
        };
        assert!(!run(Inspect).unwrap().installed);
        assert!(!root.exists());
        let info = run(Install).unwrap();
        assert!(info.installed && info.content.contains("C:/工具 软件/myterminal-cli.exe"));
        fs::write(&info.path, "custom").unwrap();
        assert!(run(Inspect).unwrap().conflict);
        assert!(run(Install).is_err());
        assert_eq!(fs::read_to_string(&info.path).unwrap(), "custom");
        assert!(run(Uninstall).is_err());
        assert_eq!(fs::read_to_string(&info.path).unwrap(), "custom");
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn uninstall_keeps_unowned_files_and_directories() {
        let base = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let crypto = CryptoService::new(base.join("key")).unwrap();
        let root = base.join(".agents");
        let run = |action| {
            setup(
                base.clone(),
                SkillTarget::Agents,
                Some("mt".into()),
                action,
                &crypto,
            )
        };
        let info = run(Install).unwrap();
        assert!(info.installed);
        run(Uninstall).unwrap();
        assert!(!root.exists());
        let dir = root.join("skills/myterminal");
        fs::create_dir_all(&dir).unwrap();
        fs::write(&info.path, info.content.as_bytes()).unwrap();
        assert!(run(Inspect).unwrap().conflict);
        assert!(run(Uninstall).is_err());
        assert_eq!(fs::read_to_string(&info.path).unwrap(), info.content);
        fs::remove_file(&info.path).unwrap();
        run(Install).unwrap();
        run(Uninstall).unwrap();
        assert!(dir.is_dir());
        run(Install).unwrap();
        fs::write(dir.join("mine.txt"), "keep").unwrap();
        run(Uninstall).unwrap();
        assert_eq!(fs::read_to_string(dir.join("mine.txt")).unwrap(), "keep");
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn update_preserves_ownership_and_rejects_user_edits() {
        let home = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let crypto = CryptoService::new(home.join("key")).unwrap();
        let run = |action, bin: &str| {
            setup(
                home.clone(),
                SkillTarget::Claude,
                Some(bin.into()),
                action,
                &crypto,
            )
        };
        run(Install, "old").unwrap();
        assert!(run(Inspect, "new").unwrap().outdated);
        let updated = run(Update, "new").unwrap();
        assert!(updated.installed && !updated.outdated);
        assert!(fs::read_to_string(&updated.path).unwrap().contains("`new`"));
        run(Uninstall, "new").unwrap();
        assert!(!home.join(".claude").exists());
        run(Install, "old").unwrap();
        fs::write(&updated.path, "custom").unwrap();
        assert!(run(Update, "new").is_err());
        assert_eq!(fs::read_to_string(&updated.path).unwrap(), "custom");
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn uninstall_rejects_replaced_files_and_links() {
        let base = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let crypto = CryptoService::new(base.join("key")).unwrap();
        let run = |action| {
            setup(
                base.clone(),
                SkillTarget::Agents,
                Some("mt".into()),
                action,
                &crypto,
            )
        };
        let info = run(Install).unwrap();
        let other = base.join("copy");
        fs::hard_link(&info.path, &other).unwrap();
        assert!(run(Uninstall).is_err());
        fs::remove_file(&other).unwrap();
        fs::rename(&info.path, &other).unwrap();
        fs::copy(&other, &info.path).unwrap();
        assert!(run(Uninstall).is_err());
        assert!(run(Inspect).unwrap().conflict);
        assert_eq!(fs::read(&info.path).unwrap(), fs::read(other).unwrap());
        fs::remove_dir_all(base).unwrap();
    }
}
