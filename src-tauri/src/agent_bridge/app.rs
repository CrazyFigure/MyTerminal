//! CLI 应用管理。读写都只接受显式字段，敏感配置只在桌面进程内合并。
use super::*;
use crate::models::{AppSettings, LocalTerminalSettings, TunnelOpenRequest, TunnelUpdateRequest};
use serde::de::DeserializeOwned;

pub const HELP: &str = r#"app RESOURCE fields | get [ID] [field,...] | set [ID] JSON
  settings bridge sync local (no ID)
  connection tunnel shell preset profile favorite: also list [query] | add JSON | delete ID
  tunnel start|stop ID
  skill get   (inspect Skill status by client)
  skill sync  (retry CC Switch Skill sync; requires desktop approval)
  CLI ships with the app. Release startup refreshes verified Skills and MCP configurations,
  including CC Switch. Restart running MCP clients to load the new version.
JSON = one object or --stdin. Arrays replace. Writes follow the current CLI config policy.
app bridge set '{"cliConfigAutoExecute":true}'  (desktop approval required to enable; false disables)
app settings get themeMode,shellFontSize
app settings set '{"shellFontSize":16}'
app connection add '{"name":"dev","host":"dev.lan","username":"me","credentialFrom":"SOURCE_ID"}'
app tunnel add '{"connectionId":"ID","name":"db","localPort":15432,"remoteHost":"localhost","remotePort":5432}'
app local set '{"defaultShellId":"ID"}'
connection: credentialFrom ID copies login, jumpVia [SSH_ID,...] replaces hops,
proxyFrom ID copies proxy (null clears).
app connection import --stdin (pipe UTF-8 JSON array, 1..64 rows, max 64 KiB, password login)
  [{"name":"db","host":"db.lan","username":"me","password":"<secret>","jumpVia":["SSH_ID"]}]
  Optional: protocol (ssh/rdp), port (22/3389), groupPath, jumpVia (SSH only, max 8 saved IDs).
  Trusted local source only. Never put passwords in arguments or logs.
  Duplicate group/name or protocol/host/port/user rejects entire batch. Returns {"ids":["..."]}.
fields shows writable keys. Commands, args, icons, notes, images and references are write-only."#;

fn invalid(msg: &str) -> AppError {
    AppError::Validation(msg.into())
}

// 可写字段同样限制回显范围。禁止整体替换含密码、私钥或授权策略的父对象。
fn fields(resource: &str) -> Result<&'static str, AppError> {
    Ok(match resource {
        "settings" => "uiLanguage themeMode updateChannel runtimeResourceRefreshIntervalSec runtimeResourceSource sshKeepaliveIntervalSec shellLatinFontFamily shellCjkFontFamily shellFontFamily shellFontSize shellLineHeight agentChatLatinFontFamily agentChatCjkFontFamily agentChatFontSize agentChatLineHeight agentChatAutoCompact agentChatCompactThreshold agentChatPasteBlockThreshold uiLatinFontFamily uiCjkFontFamily uiFontSize terminalBackground terminalForeground accentColor backgroundImage terminalBackgroundImageOpacity terminalBackgroundImageFit terminalRightClickBehavior terminalLineWrapMode terminalMatchSelection terminalCommandInputHighlight terminalCommandInputColor terminalCommandInputBold terminalGutterShowLineNumber terminalGutterShowTimestamp compactSidebar showCommandGhost localTerminalNotificationEnabled localTerminalNotificationOnlyWhenBackground connectionGroups connectionOrder quickCommands",
        "skill" => "",
        "bridge" => "defaultTimeoutSec maxOutputBytes visibleExecution cliConfigAutoExecute",
        "sync" => "autoSyncEnabled autoSyncIntervalMinutes maxBackups",
        "local" => "shellPath defaultShellId",
        "connection" => "protocol name groupPath host port username note credentialFrom jumpVia proxyFrom",
        "tunnel" => "connectionId name bindAddress localPort remoteHost remotePort",
        "shell" => "name command args icon enabled",
        "preset" => "name command icon",
        "profile" => "title cwd command",
        "favorite" => "command remark",
        _ => return Err(invalid("unknown resource; app --help")),
    })
}

fn singleton(resource: &str) -> bool {
    matches!(resource, "settings" | "bridge" | "sync" | "local")
}

#[derive(Debug, Clone)]
pub struct Operation {
    resource: String,
    verb: String,
    id: String,
    patch: Value,
    selector: String,
}

impl Operation {
    /// 客户端和服务端都解析相同语法，服务端不信任客户端的读写分类。
    pub fn parse(args: &[String]) -> Result<Self, AppError> {
        let mut parts = args.iter().map(String::as_str);
        let resource = parts.next().unwrap_or_default();
        let allowed = fields(resource)?;
        let verb = parts.next().unwrap_or_default();
        if resource == "skill" {
            if !matches!(verb, "get" | "sync") || args.len() != 2 {
                return Err(invalid("app skill get | sync"));
            }
            return Ok(Self {
                resource: resource.into(),
                verb: verb.into(),
                id: String::new(),
                patch: json!({}),
                selector: String::new(),
            });
        }
        let many = !singleton(resource);
        match verb {
            "get" | "fields" | "set" => {}
            "add" | "delete" | "list" if many => {}
            "start" | "stop" if resource == "tunnel" => {}
            _ => return Err(invalid("invalid operation; app --help")),
        }
        let id = if many && !matches!(verb, "list" | "add" | "fields") {
            parts
                .next()
                .filter(|v| !v.trim().is_empty())
                .ok_or_else(|| invalid("ID required"))?
        } else {
            ""
        };
        let selector = if matches!(verb, "list" | "get") {
            parts.next().unwrap_or_default()
        } else {
            ""
        };
        let mut patch = json!({});
        if matches!(verb, "add" | "set") {
            let raw = parts
                .next()
                .ok_or_else(|| invalid("JSON object required"))?;
            if raw.len() > 65536 {
                return Err(invalid("max 64 KiB"));
            }
            patch = serde_json::from_str(raw).map_err(|_| invalid("invalid JSON object"))?;
            let map = patch
                .as_object()
                .filter(|m| !m.is_empty())
                .ok_or_else(|| invalid("nonempty object required"))?;
            for (key, v) in map {
                if !allowed.split_whitespace().any(|f| f == key)
                    || v.is_object()
                    || v.as_array()
                        .is_some_and(|a| a.iter().any(|x| !x.is_string()))
                {
                    return Err(invalid("unsupported field or value; use fields"));
                }
                validate_value(key, v)?;
            }
        }
        if parts.next().is_some() {
            return Err(invalid("unexpected argument"));
        }
        Ok(Self {
            resource: resource.into(),
            verb: verb.into(),
            id: id.into(),
            patch,
            selector: selector.into(),
        })
    }

    fn enables_auto_execution(&self) -> bool {
        self.resource == "bridge" && self.patch["cliConfigAutoExecute"] == true
    }

    pub fn schema(&self) -> Option<Value> {
        (self.verb == "fields").then(|| json!(fields(&self.resource).unwrap()))
    }

    /// 先投影再过滤，不能通过搜索或指定列探测凭证与命令正文。
    fn project(&self, row: &Value) -> Result<Value, AppError> {
        let extra = match self.resource.as_str() {
            "connection" => "id authMethod",
            "tunnel" => "id status",
            "bridge" => "enabled cliEnabled autoExecute",
            _ if singleton(&self.resource) => "",
            _ => "id",
        };
        let allowed = fields(&self.resource)?
            .split_whitespace()
            .chain(extra.split_whitespace())
            .filter(|k| {
                !matches!(
                    *k,
                    "credentialFrom"
                        | "jumpVia"
                        | "proxyFrom"
                        | "note"
                        | "command"
                        | "args"
                        | "quickCommands"
                        | "backgroundImage"
                        | "icon"
                )
            })
            .collect::<Vec<_>>();
        let mut out = json!({});
        let keys = if self.selector.is_empty() || self.verb != "get" {
            allowed.clone()
        } else {
            self.selector.split(',').collect()
        };
        for key in keys {
            if !allowed.contains(&key) {
                return Err(invalid("unknown or write-only field"));
            }
            // 历史标题可能由启动命令拼接生成，不能间接暴露命令参数。
            if self.resource == "profile"
                && key == "title"
                && row["command"].as_str().is_some_and(|cmd| {
                    !cmd.is_empty() && row["title"].as_str().is_some_and(|t| t.contains(cmd))
                })
            {
                continue;
            }
            if let Some(value) = row.get(key) {
                out[key] = value.clone()
            }
        }
        if self.resource == "connection" && self.selector.is_empty() && self.verb != "list" {
            if let Some(hops) = row["jumpHosts"].as_array().filter(|h| !h.is_empty()) {
                out["jumpHosts"] = Value::Array(
                    hops.iter()
                        .map(
                            |h| json!({"host":h["host"],"port":h["port"],"username":h["username"]}),
                        )
                        .collect(),
                );
            }
            let proxy = &row["proxy"];
            if proxy["enabled"] == true {
                out["proxy"] =
                    json!({"host":proxy["host"],"port":proxy["port"],"type":proxy["type"]});
            }
        }
        Ok(out)
    }
}

fn validate_value(key: &str, v: &Value) -> Result<(), AppError> {
    let choices = match key {
        "uiLanguage" => "zh-CN en-US",
        "themeMode" => "light dark",
        "updateChannel" => "github cnb",
        "runtimeResourceSource" => "system docker podman kubernetes",
        "terminalBackgroundImageFit" => "cover contain stretch tile center",
        "terminalRightClickBehavior" => "menu paste disabled",
        "terminalLineWrapMode" => "wrap horizontal",
        "protocol" => "ssh rdp",
        _ => "",
    };
    if !choices.is_empty() && !choices.split_whitespace().any(|s| v == s) {
        return Err(invalid("invalid option"));
    }
    let range = match key {
        "shellFontSize" | "agentChatFontSize" if key != "agentChatFontSize" || v != 0 => (8., 48.),
        "uiFontSize" => (10., 24.),
        "shellLineHeight" | "agentChatLineHeight" => (1., 2.5),
        "agentChatCompactThreshold" => (0.3, 0.95),
        "agentChatPasteBlockThreshold" => (0., 1000000.),
        "terminalBackgroundImageOpacity" => (0., 1.),
        "sshKeepaliveIntervalSec" => (10., 300.),
        "runtimeResourceRefreshIntervalSec" => (1., 300.),
        "defaultTimeoutSec" => (1., 3600.),
        "maxOutputBytes" => (1024., 10000000.),
        "autoSyncIntervalMinutes" => (1., 10080.),
        "maxBackups" => (1., 1000.),
        "port" | "localPort" | "remotePort" => (1., 65535.),
        _ => return Ok(()),
    };
    if !v.as_f64().is_some_and(|n| (range.0..=range.1).contains(&n)) {
        return Err(invalid(&format!("{key}: {}..{}", range.0, range.1)));
    }
    Ok(())
}

mod changes;
mod import;
use changes::Change;
pub use import::validate_import;

/// 仅加载当前资源所属的配置文件，不读取会话历史和无关凭据。
fn load(
    op: &Operation,
    storage: &StorageService,
    crypto: &CryptoService,
) -> Result<Value, AppError> {
    Ok(match op.resource.as_str() {
        "settings" | "sync" | "bridge" => json!(storage.load_settings(crypto)?),
        "connection" => json!(storage.load_connections(crypto)?),
        "tunnel" => json!(storage.load_tunnels()?),
        "favorite" => json!(storage.load_favorite_commands()?),
        _ => json!(storage.load_local_terminals()?),
    })
}

impl Operation {
    fn section(&self) -> Option<&'static str> {
        match self.resource.as_str() {
            "sync" => Some("webdav"),
            "bridge" => Some("agentBridge"),
            "shell" => Some("shells"),
            "preset" => Some("commands"),
            "profile" => Some("profiles"),
            _ => None,
        }
    }

    fn rows<'a>(&self, doc: &'a Value) -> &'a Value {
        self.section().map_or(doc, |k| &doc[k])
    }

    fn target<'a>(&self, doc: &'a Value) -> Result<&'a Value, AppError> {
        let rows = self.rows(doc);
        if singleton(&self.resource) {
            return Ok(rows);
        }
        find(rows, &self.id)
    }

    fn read(&self, doc: &Value) -> Result<Value, AppError> {
        if self.verb == "get" {
            return self.project(self.target(doc)?);
        }
        let query = self.selector.to_lowercase();
        let mut result = Vec::new();
        for row in self.rows(doc).as_array().into_iter().flatten() {
            let mut item = self.project(row)?;
            let map = item.as_object_mut().unwrap();
            if !map
                .values()
                .any(|v| v.to_string().to_lowercase().contains(&query))
            {
                continue;
            }
            if self.resource == "connection" {
                map.remove("authMethod");
            }
            map.retain(|_, v| !v.is_null() && v != "");
            result.push(item);
        }
        Ok(Value::Array(result))
    }
}

fn find<'a>(rows: &'a Value, id: &str) -> Result<&'a Value, AppError> {
    rows.as_array()
        .and_then(|a| a.iter().find(|row| row["id"] == id))
        .ok_or_else(|| invalid("ID not found"))
}

#[derive(Clone, Debug)]
pub struct Pending {
    op: Operation,
    encrypted_import: Option<String>,
    digest: String,
    pub(super) preview: String,
}

fn digest(doc: &Value) -> String {
    format!("{:x}", Sha256::digest(doc.to_string().as_bytes()))
}

impl Pending {
    pub(super) fn label(&self) -> String {
        // 收起的审批卡片也必须显示此次操作将持续放行后续写入。
        if self.op.enables_auto_execution() {
            return "bridge set · 开启 CLI 自动修改应用配置".into();
        }
        format!("{} {}", self.op.resource, self.op.verb)
    }
    /// 审批队列只保存公开参数和版本指纹，不保留解密后的配置。
    fn prepare(op: Operation, doc: Value) -> Result<Self, AppError> {
        let digest = digest(&doc);
        let mut preview = json!({"resource":op.resource,"action":op.verb,"changes":op.patch});
        if op.enables_auto_execution() {
            preview["warning"] = json!("批准后，所有接入此实例的 CLI 客户端均可免审批修改配置、删除连接、复用凭据、管理隧道和更改本地启动命令，直至关闭。");
        }
        if op.verb != "add" && !singleton(&op.resource) {
            preview["target"] = op.project(op.target(&doc)?)?;
        }
        if let Some(source) = op.patch.get("credentialFrom") {
            let id = source
                .as_str()
                .ok_or_else(|| invalid("credentialFrom requires ID"))?;
            preview["credentialSource"] = op.project(find(&doc, id)?)?;
        }
        if let Some(ids) = op.patch.get("jumpVia") {
            let ids = ids
                .as_array()
                .ok_or_else(|| invalid("jumpVia requires SSH IDs"))?;
            let mut hops = Vec::new();
            for id in ids {
                let source = find(&doc, id.as_str().ok_or_else(|| invalid("invalid jump ID"))?)?;
                hops.push(op.project(source)?);
            }
            preview["jumpSources"] = Value::Array(hops);
        }
        if let Some(id) = op.patch.get("proxyFrom").and_then(Value::as_str) {
            preview["proxySource"] = op.project(find(&doc, id)?)?;
        }
        if op.resource == "connection" && matches!(op.verb.as_str(), "add" | "set") {
            preview["warning"] =
                json!("保存后目标主机可使用该凭据登录，请核对主机和账号。关联隧道将停止。");
        }
        Change::build(&op, doc)?;
        Ok(Self {
            op,
            encrypted_import: None,
            digest,
            preview: serde_json::to_string_pretty(&preview)?,
        })
    }

    fn rebuild(&self, doc: Value) -> Result<Change, AppError> {
        if self.digest != digest(&doc) {
            return Err(invalid("configuration changed; review again"));
        }
        Change::build(&self.op, doc)
    }

    pub(super) fn execute(
        &self,
        runtime: &AgentBridgeRuntime,
        storage: &StorageService,
        crypto: &CryptoService,
        automatic: bool,
    ) -> Result<Value, AppError> {
        // 不在等待审批期间占锁。并行批准的写请求串行复核，避免旧快照覆盖新值。
        static WRITES: Mutex<()> = Mutex::new(());
        let _guard = WRITES.lock().map_err(|_| invalid("configuration busy"))?;
        let app = runtime
            .app_handle
            .lock()
            .ok()
            .and_then(|a| a.clone())
            .ok_or_else(|| invalid("desktop unavailable"))?;
        // 排队等待写锁期间可能已撤销自动执行权限，落盘前按最新策略复核。
        let policy = storage.load_settings(crypto)?.agent_bridge;
        if automatic && !policy.cli_config_auto_execute {
            return Err(invalid("CLI config auto-execution disabled"));
        }
        if !policy.cli_enabled {
            return Err(invalid("CLI disabled"));
        }
        // 同步涉及其它应用的文件，必须人工批准，并按预览指纹再次核对。
        if self.op.resource == "skill" {
            if automatic {
                return Err(invalid("desktop approval required"));
            }
            let report = commands::cli::cc_switch::run(&app, crypto, Some(&self.digest))?;
            return Ok(json!(report.clients));
        }
        // 审批队列只保留密文，落盘时在连接写锁内复核整个快照。
        if let Some(payload) = &self.encrypted_import {
            let state = app.state::<AppState>();
            let ids = commands::connections::append_connections(&state, |current| {
                self.rebuild_import(current, crypto, payload)
            })?;
            let _ = app.emit("cli-config-changed", "connection");
            return Ok(json!({"ids":ids}));
        }
        let change = self.rebuild(load(&self.op, storage, crypto)?)?;
        let id = change.save(&app, &self.op).map_err(AppError::Validation)?;
        let _ = app.emit("cli-config-changed", &self.op.resource);
        Ok(if id.is_empty() {
            json!({"ok":true})
        } else {
            json!({"id":id})
        })
    }
}

pub(super) fn handle(
    runtime: &AgentBridgeRuntime,
    storage: &StorageService,
    crypto: &CryptoService,
    settings: &AgentBridgeSettings,
    body: &str,
) -> Result<Value, AppError> {
    let args: Vec<String> =
        serde_json::from_str(body).map_err(|_| invalid("invalid app request"))?;
    // 导入有独立输入契约，不把密码放进普通 patch 或审批预览。
    if let [resource, verb, raw] = args.as_slice() {
        if resource == "connection" && verb == "import" {
            let current = storage.load_connections(crypto)?;
            let pending = Pending::prepare_import(raw, &current, crypto)?;
            return submit_write(pending, runtime, storage, crypto, settings);
        }
    }
    let op = Operation::parse(&args)?;
    if op.resource == "skill" {
        let app = runtime
            .app_handle
            .lock()
            .ok()
            .and_then(|a| a.clone())
            .ok_or_else(|| invalid("desktop unavailable"))?;
        let report = commands::cli::cc_switch::run(&app, crypto, None)?;
        if op.verb == "get" {
            return Ok(json!(report.clients));
        }
        let digest = report
            .revision
            .ok_or_else(|| invalid("no verified CC Switch updates available"))?;
        let preview = format!(
            "同步 CC Switch 本地 Skill 和已启用副本：{}",
            report.targets.join(", ")
        );
        return requests::submit_config(
            runtime,
            Pending {
                op,
                encrypted_import: None,
                digest,
                preview,
            },
        );
    }
    if let Some(schema) = op.schema() {
        return Ok(schema);
    }
    let doc = load(&op, storage, crypto)?;
    if matches!(op.verb.as_str(), "list" | "get") {
        return op.read(&doc);
    }
    let pending = Pending::prepare(op, doc)?;
    submit_write(pending, runtime, storage, crypto, settings)
}

fn submit_write(
    pending: Pending,
    runtime: &AgentBridgeRuntime,
    storage: &StorageService,
    crypto: &CryptoService,
    settings: &AgentBridgeSettings,
) -> Result<Value, AppError> {
    // 授权仅对新请求生效，SSH 全局开关和连接白名单不参与应用配置审批。
    if settings.cli_config_auto_execute {
        return pending.execute(runtime, storage, crypto, true);
    }
    requests::submit_config(runtime, pending)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<Operation, AppError> {
        Operation::parse(&args.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    fn fixtures() -> Value {
        let conn:ConnectionProfile=serde_json::from_value(json!({
            "id":"src","name":"开发","host":"localhost","username":"guest","password":"hidden",
            "note":"hidden","privateKeyText":"hidden","passphrase":"hidden","privateKeyPath":"hidden",
            "jumpHosts":[{"host":"jump","username":"demo","password":"hidden"}],
            "proxy":{"enabled":true,"host":"proxy","port":8080,"password":"hidden"}
        })).unwrap();
        json!([conn])
    }

    #[test]
    fn bridge_policy_requires_boolean_and_warns_before_enabling() {
        let doc = json!(AppSettings::default());
        let parse_policy = |body: &str| parse(&["bridge", "set", body]).unwrap();
        let pending = Pending::prepare(
            parse_policy(r#"{"cliConfigAutoExecute":true}"#),
            doc.clone(),
        )
        .unwrap();
        assert!(pending.label().contains("开启"));
        assert!(pending.preview.contains("免审批"));
        assert!(Pending::prepare(parse_policy(r#"{"cliConfigAutoExecute":"true"}"#), doc).is_err());
    }

    #[test]
    fn forbids_secrets_malformed_and_out_of_range_inputs() {
        for args in [
            vec!["connection", "set", "src", r#"{"password":"hidden"}"#],
            vec![
                "connection",
                "set",
                "src",
                r#"{"proxy":{"password":"hidden"}}"#,
            ],
            vec!["settings", "set", r#"{"webdav":{"password":"hidden"}}"#],
            vec!["settings", "set", r#"{"shellFontSize":0}"#],
            vec!["settings", "set", r#"{"terminalLineWrapMode":"other"}"#],
            vec!["settings", "set", r#"{"sshKeepaliveIntervalSec":301}"#],
            vec!["bridge", "set", r#"{"autoExecute":true}"#],
            vec!["bridge", "set", r#"{"cliEnabled":false}"#],
            vec!["bridge", "set", r#"{"allowedConnectionIds":["id"]}"#],
            vec!["local", "set", "{}"],
            vec!["local", "set", "hidden"],
            vec!["tunnel", "start"],
            vec!["connection", "delete", "id", "extra"],
            vec!["shell", "stop", "id"],
            vec!["settings", "delete"],
        ] {
            let error = parse(&args).unwrap_err();
            assert!(!error.to_string().contains("hidden"));
        }
    }

    #[test]
    fn filters_and_selectors_cannot_probe_private_fields() {
        let doc = fixtures();
        for args in [vec!["connection", "get", "src"], vec!["connection", "list"]] {
            let out = parse(&args).unwrap().read(&doc).unwrap();
            assert!(!out.to_string().contains("hidden"));
        }
        assert_eq!(
            parse(&["connection", "list", "hidden"])
                .unwrap()
                .read(&doc)
                .unwrap(),
            json!([])
        );
        for key in [
            "password",
            "privateKeyText",
            "proxy",
            "jumpHosts",
            "note",
            "passphrase",
        ] {
            assert!(parse(&["connection", "get", "src", key])
                .unwrap()
                .read(&doc)
                .is_err());
        }
        let out = parse(&["connection", "get", "src", "host,port"])
            .unwrap()
            .read(&doc)
            .unwrap();
        assert_eq!(out, json!({"host":"localhost","port":22}));
    }

    #[test]
    fn credentials_stay_in_process_and_changes_invalidate_approval() {
        let mut doc = fixtures();
        let op=parse(&["connection","add",r#"{"name":"copy","host":"target","username":"demo","credentialFrom":"src","jumpVia":["src"],"proxyFrom":"src"}"#]).unwrap();
        let pending = Pending::prepare(op, doc.clone()).unwrap();
        assert!(!format!("{pending:?}").contains("hidden"));
        assert!(pending.preview.contains("target"));
        let Change::Connection(c) = pending.rebuild(doc.clone()).unwrap() else {
            panic!()
        };
        assert_eq!(c.password, "hidden");
        assert_eq!(c.jump_hosts[0].host, "localhost");
        assert_eq!(c.proxy.password.as_deref(), Some("hidden"));
        doc[0]["password"] = json!("different");
        assert!(pending.rebuild(doc).is_err());
    }

    #[test]
    fn local_shell_must_be_available_and_builtin_is_protected() {
        let doc = json!({"commands":[{"id":"shell","name":"terminal","builtIn":true}],"shells":[{"id":"cmd","enabled":false,"command":"cmd.exe"}]});
        for args in [
            vec!["local", "set", r#"{"defaultShellId":"cmd"}"#],
            vec!["preset", "delete", "shell"],
            vec!["profile", "add", r#"{"cwd":""}"#],
        ] {
            assert!(Pending::prepare(parse(&args).unwrap(), doc.clone()).is_err());
        }
    }

    #[test]
    fn write_only_bodies_are_not_searchable() {
        for resource in ["favorite", "shell", "preset", "profile"] {
            let doc =
                json!([{"id":"id","command":"hidden","args":["hidden"],"title":"hidden · home"}]);
            let out = parse(&[resource, "list", "hidden"])
                .unwrap()
                .read(&doc)
                .unwrap();
            assert_eq!(out, json!([]));
        }
    }

    #[test]
    fn tunnel_actions_and_patch_keep_identity() {
        let doc = json!([{"id":"t","connectionId":"c","name":"db","localPort":15432,"remoteHost":"localhost","remotePort":5432}]);
        for verb in ["start", "stop", "delete"] {
            assert!(Pending::prepare(parse(&["tunnel", verb, "t"]).unwrap(), doc.clone()).is_ok());
            assert!(Pending::prepare(parse(&["tunnel", verb, "x"]).unwrap(), doc.clone()).is_err());
        }
        let op = parse(&["tunnel", "set", "t", r#"{"name":"db2"}"#]).unwrap();
        let Change::EditTunnel(t) = Change::build(&op, doc).unwrap() else {
            panic!()
        };
        assert_eq!(t.name, "db2");
        assert_eq!(t.remote_port, 5432);
    }
}
