//! 只管理用户级配置中的 myterminal 服务，保留其他服务、凭据以及 TOML 注释。
use super::{ownership, SkillAction, SkillTarget};
use crate::{
    agent_bridge::resolve_durable_mcp_cli_executable, crypto::CryptoService, error::AppError,
    state::AppState,
};
use rusqlite::{Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, value::RawValue, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use tauri::Manager;
use toml_edit::{DocumentMut, Item, Table};

const NAME: &str = "myterminal";
const OWNER: &str = "MYTERMINAL_MANAGED";
const LIMIT: u64 = 16 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSetup {
    path: String,
    installed: bool,
    outdated: bool,
    conflict: bool,
    available: bool,
    managed_copy: bool,
    content: String,
}

fn invalid() -> AppError {
    AppError::Validation("Cannot safely edit this MCP configuration. No changes made.".into())
}

/// 只接受预设目标。Claude 自定义目录与 Codex Home 均以绝对路径为准。
fn config_path(home: &Path, target: SkillTarget) -> Result<PathBuf, AppError> {
    let custom = |key| {
        std::env::var_os(key)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    };
    Ok(match target {
        SkillTarget::Codex => custom("CODEX_HOME")
            .unwrap_or_else(|| home.join(".codex"))
            .join("config.toml"),
        SkillTarget::Claude => custom("CLAUDE_CONFIG_DIR")
            .unwrap_or_else(|| home.to_owned())
            .join(".claude.json"),
        SkillTarget::Antigravity => home.join(".gemini").join("config").join("mcp_config.json"),
        SkillTarget::Agents => return Err(invalid()),
    })
}

/// 不读取链接、共享硬链接或超大文件，避免把敏感配置内容带入错误信息。
fn read_config(path: &Path) -> Result<Option<String>, AppError> {
    // 客户端配置目录若被替换为链接，拒绝向其重定向的位置写入。
    for parent in path
        .ancestors()
        .skip(1)
        .take(if path.ends_with("mcp_config.json") {
            2
        } else {
            1
        })
    {
        match ownership::directory_id(parent) {
            Ok(_) => (),
            Err(err) if err.kind() == io::ErrorKind::NotFound => (),
            Err(err) => return Err(err.into()),
        }
    }
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    if !meta.is_file() || ownership::linked(&meta) || meta.len() > LIMIT {
        return Err(invalid());
    }
    let file = fs::File::open(path)?;
    ownership::identity(&file)?;
    let mut text = String::new();
    file.take(LIMIT + 1).read_to_string(&mut text)?;
    if text.len() as u64 > LIMIT {
        return Err(invalid());
    }
    Ok(Some(text))
}

/// 使用带本机验证的环境变量标识归属。只签入配置摘要，不把密钥或 Bridge 令牌写进客户端。
fn fingerprint(path: &Path, server: &Value) -> Result<String, AppError> {
    let mut hash = Sha256::new();
    hash.update(b"myterminal-mcp-v1\0");
    hash.update(path.as_os_str().as_encoded_bytes());
    let mut sorted = server.clone();
    sorted.sort_all_objects();
    hash.update(serde_json::to_vec(&sorted)?);
    Ok(super::scoped_digest(format!("{:x}", hash.finalize())))
}

fn toml_config(value: &Value) -> Result<String, AppError> {
    // 显式使用独立表，避免生成内联 mcp_servers 覆盖客户端的其他服务。
    let body = toml_edit::ser::to_string(value).map_err(|_| invalid())?;
    Ok(format!("[mcp_servers.myterminal]\n{body}"))
}

/// 使用原始 JSON 值保留客户端私有字段的精度，拒绝重复键，避免歧义覆盖。
#[derive(Default)]
struct Object(BTreeMap<String, Box<RawValue>>);

impl<'de> serde::Deserialize<'de> for Object {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = Object;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("JSON object")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Object, A::Error> {
                let mut result = Object::default();
                while let Some((key, value)) = map.next_entry()? {
                    if result.0.insert(key, value).is_some() {
                        return Err(serde::de::Error::custom("duplicate key"));
                    }
                }
                Ok(result)
            }
        }
        deserializer.deserialize_map(Visitor)
    }
}

enum Config {
    Toml(DocumentMut),
    Json(Object, Object),
}

impl Config {
    fn parse(text: &str, codex: bool) -> Result<(Self, Option<Value>), AppError> {
        if codex {
            let doc = text.parse::<DocumentMut>().map_err(|_| invalid())?;
            let entry = match doc.get("mcp_servers") {
                None => None,
                Some(servers) => servers.as_table().ok_or_else(invalid)?.get(NAME),
            };
            let value = entry
                .map(|item| {
                    toml_edit::de::from_document({
                        let mut doc = DocumentMut::new();
                        *doc.as_table_mut() = item.as_table().ok_or_else(invalid)?.clone();
                        doc
                    })
                    .map_err(|_| invalid())
                })
                .transpose()?;
            Ok((Self::Toml(doc), value))
        } else {
            let root = serde_json::from_str::<Object>(text).map_err(|_| invalid())?;
            let servers = root
                .0
                .get("mcpServers")
                .map(|v| serde_json::from_str::<Object>(v.get()))
                .transpose()
                .map_err(|_| invalid())?
                .unwrap_or_default();
            let value = servers
                .0
                .get(NAME)
                .map(|v| serde_json::from_str(v.get()))
                .transpose()
                .map_err(|_| invalid())?;
            Ok((Self::Json(root, servers), value))
        }
    }

    fn render(self, entry: Option<Value>) -> Result<String, AppError> {
        match self {
            Self::Toml(mut doc) => {
                if doc.get("mcp_servers").is_none() {
                    let mut table = Table::new();
                    table.set_implicit(true);
                    doc["mcp_servers"] = Item::Table(table);
                }
                let servers = doc["mcp_servers"].as_table_mut().ok_or_else(invalid)?;
                if let Some(value) = entry {
                    let mut generated = toml_config(&value)?
                        .parse::<DocumentMut>()
                        .map_err(|_| invalid())?;
                    servers.insert(NAME, std::mem::take(&mut generated["mcp_servers"][NAME]));
                } else {
                    servers.remove(NAME);
                }
                Ok(doc.to_string())
            }
            Self::Json(mut root, mut servers) => {
                if let Some(value) = entry {
                    servers
                        .0
                        .insert(NAME.into(), serde_json::value::to_raw_value(&value)?);
                } else {
                    servers.0.remove(NAME);
                }
                root.0.insert(
                    "mcpServers".into(),
                    RawValue::from_string(serde_json::to_string_pretty(&servers.0)?)?,
                );
                Ok(serde_json::to_string_pretty(&root.0)? + "\n")
            }
        }
    }
}

/// 同目录原子替换，发布前重读检查并发修改；从不删除共享配置文件。
fn save(path: &Path, original: Option<&str>, next: &str) -> Result<(), AppError> {
    let parent = path.parent().ok_or_else(invalid)?;
    fs::create_dir_all(parent)?;
    if next.len() as u64 > LIMIT {
        return Err(invalid());
    }
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(next.as_bytes())?;
    temp.as_file().sync_all()?;
    if read_config(path)?.as_deref() != original {
        return Err(invalid());
    }
    if original.is_some() {
        temp.as_file()
            .set_permissions(fs::metadata(path)?.permissions())?;
        temp.persist(path).map_err(|e| e.error)?;
    } else {
        temp.persist_noclobber(path).map_err(|e| e.error)?;
    }
    Ok(())
}

/// 旧版复制的配置没有归属凭据。仅接受模板完全一致且位于当前运行时目录的指纹文件。
/// 直接安装仍需手动迁移。CC Switch 还须核对主记录及启用范围。
fn legacy_matches(current: &Value, desired: &Value, cli: &Path) -> bool {
    let Some(dir) = cli.parent() else {
        return false;
    };
    let Some(command) = current["command"].as_str() else {
        return false;
    };
    let path = Path::new(command);
    if !dir.ends_with("mcp-runtime") || path.parent() != Some(dir) {
        return false;
    }
    let Some(hash) = path
        .file_name()
        .and_then(|s| s.to_str())
        .and_then(|s| s.strip_prefix("myterminal-cli-"))
        .and_then(|s| s.strip_suffix(std::env::consts::EXE_SUFFIX))
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    else {
        return false;
    };
    let mut expected = desired.clone();
    expected["command"] = json!(dir.join(format!(
        "myterminal-cli-{hash}{}",
        std::env::consts::EXE_SUFFIX
    )));
    if *current != expected || ownership::directory_id(dir).is_err() {
        return false;
    }
    // 不执行配置里的程序。排除链接、空文件及异常大小后，按文件内容复核版本指纹。
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if !meta.is_file()
        || ownership::linked(&meta)
        || meta.len() == 0
        || meta.len() > 512 * 1024 * 1024
    {
        return false;
    }
    let Ok(file) = fs::File::open(path) else {
        return false;
    };
    let mut digest = Sha256::new();
    ownership::identity(&file).is_ok()
        && io::copy(&mut file.take(meta.len() + 1), &mut digest).ok() == Some(meta.len())
        && format!("{:x}", digest.finalize()) == hash
}

/// 直接安装与 CC Switch 共享启动参数，第三方副本不写入卸载凭据。
fn server_template(cli: Option<&Path>, data: &Path, codex: bool) -> Value {
    let mut desired = json!({"command":cli,"args":["mcp","--stdio"],"env":{"MYTERMINAL_DATA_DIR":data,"MYTERMINAL_BRIDGE_SELECTION":"latest"}});
    if !codex {
        desired["type"] = json!("stdio");
    }
    desired
}

fn setup(
    path: &Path,
    cli: Option<&Path>,
    data: &Path,
    action: SkillAction,
    crypto: &CryptoService,
) -> Result<McpSetup, AppError> {
    let codex = path.extension().is_some_and(|v| v == "toml");
    let mut desired = server_template(cli, data, codex);
    let content = if cli.is_none() {
        String::new()
    } else if codex {
        toml_config(&desired)?
    } else {
        serde_json::to_string_pretty(&json!({"mcpServers":{"myterminal":desired}}))?
    };
    let original = read_config(path)?;
    let text = original.as_deref().unwrap_or(if codex { "" } else { "{}" });
    let (config, existing) = Config::parse(text.trim_start_matches('\u{feff}'), codex)?;
    let mut installed = false;
    let mut outdated = false;
    let mut legacy = false;
    let mut disabled = None;
    if let Some(mut current) = existing.clone() {
        // Antigravity 保存配置时会省略默认的 stdio 类型，并写入客户端启停状态。
        // 只兼容这两种等价变换，其他字段仍参与归属校验，非法类型不能绕过冲突保护。
        if path.ends_with("mcp_config.json") {
            if let Some(server) = current.as_object_mut() {
                server.entry("type").or_insert_with(|| json!("stdio"));
                if server.get("disabled").is_some_and(Value::is_boolean) {
                    disabled = server.remove("disabled");
                }
            }
        }
        let tag = current
            .get_mut("env")
            .and_then(Value::as_object_mut)
            .and_then(|env| env.remove(OWNER));
        let proof = tag
            .as_ref()
            .and_then(Value::as_str)
            .and_then(|v| crypto.decrypt_local(v).ok());
        // 旧开发版凭据仅对原开发数据目录有效。显式共用正式版目录时不能手动接管。
        let expected = fingerprint(path, &current)?;
        let legacy_dev = data.ends_with(".myterminal-data")
            && current.pointer("/env/MYTERMINAL_DATA_DIR")
                == desired.pointer("/env/MYTERMINAL_DATA_DIR");
        installed = proof
            .as_deref()
            .is_some_and(|saved| super::matches_digest(saved, &expected, legacy_dev));
        // 无效凭据不允许回退到旧版识别，防止已修改的托管项被接管。
        legacy = !matches!(action, SkillAction::Refresh)
            && (!expected.starts_with("dev:") || legacy_dev)
            && tag.is_none()
            && cli.is_some_and(|cli| legacy_matches(&current, &desired, cli));
        outdated = legacy || (installed && cli.is_some() && current != desired);
    }
    let conflict = existing.is_some() && !installed && !legacy;
    // 自动更新须在同一次读取中验证已托管、确实过期、数据目录未切换。
    // 旧配置的手动迁移权限不能被后台任务复用。
    let action = match action {
        SkillAction::Refresh
            if installed
                && outdated
                && existing
                    .as_ref()
                    .and_then(|v| v.pointer("/env/MYTERMINAL_DATA_DIR"))
                    == desired.pointer("/env/MYTERMINAL_DATA_DIR") =>
        {
            SkillAction::Update
        }
        SkillAction::Refresh => SkillAction::Inspect,
        other => other,
    };
    if !matches!(action, SkillAction::Inspect) {
        let entry = match action {
            SkillAction::Uninstall if installed => None,
            SkillAction::Install | SkillAction::Update
                if cli.is_some()
                    && (matches!(action, SkillAction::Install) && existing.is_none()
                        || matches!(action, SkillAction::Update) && (installed || legacy)) =>
            {
                desired["env"][OWNER] = json!(crypto.encrypt_local(&fingerprint(path, &desired)?)?);
                // 客户端开关不属于启动参数，签入标准配置后再原样保留用户的选择。
                if let Some(value) = disabled {
                    desired["disabled"] = value;
                }
                Some(desired)
            }
            _ => return Err(invalid()),
        };
        let mut next = config.render(entry.clone())?;
        if Config::parse(&next, codex)?.1 != entry {
            return Err(invalid());
        }
        if text.starts_with('\u{feff}') {
            next.insert(0, '\u{feff}');
        }
        save(path, original.as_deref(), &next)?;
        installed = entry.is_some();
        outdated = false;
    }
    Ok(McpSetup {
        path: path.to_string_lossy().into_owned(),
        installed,
        outdated,
        conflict,
        available: cli.is_some(),
        managed_copy: false,
        content,
    })
}

/// 后台检查和手动安装共用预设路径与原子写入逻辑。
pub(super) fn refresh(
    home: &Path,
    target: SkillTarget,
    cli: &Path,
    data: &Path,
    crypto: &CryptoService,
) -> Result<(), AppError> {
    let path = config_path(home, target)?;
    setup(&path, Some(cli), data, SkillAction::Refresh, crypto)?;
    Ok(())
}

/// 仅接受本实例的标准服务，旧命令须通过运行时目录和文件摘要校验。
/// 查询列与客户端路径对应，Gemini CLI 与 Antigravity 分开处理。
fn cc_paths(
    db: &Connection,
    home: &Path,
    desired: &Value,
    cli: &Path,
    write: bool,
) -> Result<Vec<PathBuf>, AppError> {
    let row = db
        .query_row(
            "SELECT server_config, enabled_codex, enabled_claude, enabled_agy, enabled_gemini
         FROM mcp_servers WHERE id='myterminal' AND length(server_config)<=65536",
            [],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    [r.get::<_, bool>(1)?, r.get(2)?, r.get(3)?, r.get(4)?],
                ))
            },
        )
        .optional()
        .map_err(|_| invalid())?;
    let Some((raw, enabled)) = row else {
        return Ok(Vec::new());
    };
    let current: Value = serde_json::from_str(&raw).map_err(|_| invalid())?;
    if current != *desired {
        if !legacy_matches(&current, desired, cli) {
            return Err(invalid());
        }
        if write {
            let changed = db.execute("UPDATE mcp_servers SET server_config=?1 WHERE id='myterminal' AND server_config=?2",
                [desired.to_string(), raw]).map_err(|_| invalid())?;
            if changed != 1 {
                return Err(invalid());
            }
        }
    }
    let paths = [
        config_path(home, SkillTarget::Codex)?,
        config_path(home, SkillTarget::Claude)?,
        config_path(home, SkillTarget::Antigravity)?,
        home.join(".gemini/settings.json"),
    ];
    Ok(paths
        .into_iter()
        .zip(enabled)
        .filter_map(|(path, on)| on.then_some(path))
        .collect())
}

/// 保留客户端写入的开关和超时，不接管直接安装或自定义参数。
fn cc_copy(path: &Path, desired: &Value, cli: &Path, write: bool) -> Result<bool, AppError> {
    let Some(text) = read_config(path)? else {
        return Ok(false);
    };
    let codex = path.extension().is_some_and(|v| v == "toml");
    let (config, Some(mut entry)) = Config::parse(text.trim_start_matches('\u{feff}'), codex)?
    else {
        return Ok(false);
    };
    let mut normalized = entry.clone();
    let server = normalized.as_object_mut().ok_or_else(invalid)?;
    server.entry("type").or_insert_with(|| json!("stdio"));
    for key in ["disabled", "enabled"] {
        if server.get(key).is_some_and(Value::is_boolean) {
            server.remove(key);
        }
    }
    if path.ends_with("settings.json") && server.get("timeout").is_some_and(Value::is_u64) {
        server.remove("timeout");
    }
    if normalized == *desired {
        return Ok(true);
    }
    // 上次写入中断或文件被占用时，副本可能落后主记录多个版本。
    if !legacy_matches(&normalized, desired, cli) {
        return Ok(false);
    }
    if write {
        entry["command"] = desired["command"].clone();
        let mut next = config.render(Some(entry.clone()))?;
        if Config::parse(&next, codex)?.1 != Some(entry) {
            return Err(invalid());
        }
        if text.starts_with('\u{feff}') {
            next.insert(0, '\u{feff}');
        }
        save(path, Some(&text), &next)?;
    }
    Ok(true)
}

/// 主记录先提交，避免 CC Switch 下次分发时回退。单个客户端失败可在下次启动重试。
pub(super) fn refresh_cc(home: &Path, cli: &Path, data: &Path) -> Result<(), AppError> {
    let Some(mut db) = super::cc_switch::database(home, true)? else {
        return Ok(());
    };
    let desired = server_template(Some(cli), data, false);
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|_| invalid())?;
    let paths = cc_paths(&tx, home, &desired, cli, true)?;
    tx.commit().map_err(|_| invalid())?;
    for path in paths {
        if cc_copy(&path, &desired, cli, true).is_err() {
            eprintln!("Skipping CC Switch MCP client");
        }
    }
    Ok(())
}

/// 设置页只展示已核验的副本，避免把它误报为可接管的旧安装。
fn managed_copy(home: &Path, path: &Path, cli: &Path, data: &Path) -> Result<bool, AppError> {
    let Some(db) = super::cc_switch::database(home, false)? else {
        return Ok(false);
    };
    let desired = server_template(Some(cli), data, false);
    if !cc_paths(&db, home, &desired, cli, false)?
        .iter()
        .any(|p| p == path)
    {
        return Ok(false);
    }
    cc_copy(path, &desired, cli, false)
}

/// 只返回 MyTerminal 的示例和状态，不将其他 MCP 服务或客户端密钥传给前端。
#[tauri::command(async)]
pub fn mcp_setup(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    target: SkillTarget,
    action: SkillAction,
) -> Result<McpSetup, String> {
    let _guard = super::SETUP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let home = app.path().home_dir().map_err(|e| e.to_string())?;
    let path = config_path(&home, target)?;
    let runtime = resolve_durable_mcp_cli_executable();
    let data = state.storage.data_dir_path();
    let mut result =
        setup(&path, runtime.as_deref(), data, action, &state.crypto).map_err(String::from)?;
    if !result.installed && (result.outdated || result.conflict) {
        result.managed_copy = runtime
            .as_deref()
            .is_some_and(|cli| managed_copy(&home, &path, cli, data).unwrap_or(false));
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use SkillAction::*;

    #[test]
    fn cc_refresh_preserves_client_options_and_retries_stale_copies() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        for dir in [".cc-switch", ".gemini/config", "mcp-runtime"] {
            fs::create_dir_all(home.join(dir)).unwrap();
        }
        let runtime = |bytes: &[u8]| {
            let file = home.join("mcp-runtime").join(format!(
                "myterminal-cli-{:x}{}",
                Sha256::digest(bytes),
                std::env::consts::EXE_SUFFIX
            ));
            fs::write(&file, bytes).unwrap();
            file
        };
        let old = runtime(b"old");
        let new = runtime(b"new");
        let db = Connection::open(home.join(".cc-switch/cc-switch.db")).unwrap();
        db.execute_batch("CREATE TABLE mcp_servers(id TEXT PRIMARY KEY,server_config TEXT,enabled_codex INTEGER,enabled_claude INTEGER,enabled_agy INTEGER,enabled_gemini INTEGER)").unwrap();
        let original = server_template(Some(&old), home, false);
        db.execute(
            "INSERT INTO mcp_servers VALUES('myterminal',?1,0,0,0,1)",
            [original.to_string()],
        )
        .unwrap();
        let agy = home.join(".gemini/config/mcp_config.json");
        let gemini = home.join(".gemini/settings.json");
        let mut copy = json!({"mcpServers":{"myterminal":original,"other":{"command":"keep"}}});
        copy["mcpServers"][NAME]["disabled"] = json!(true);
        fs::write(&agy, copy.to_string()).unwrap();
        let entry = copy["mcpServers"][NAME].as_object_mut().unwrap();
        entry.remove("type");
        entry.remove("disabled");
        entry.insert("timeout".into(), json!(60000));
        fs::write(&gemini, copy.to_string()).unwrap();
        let refresh = || refresh_cc(home, &new, home);
        let read = |path: &Path| {
            serde_json::from_str::<Value>(&fs::read_to_string(path).unwrap()).unwrap()
        };
        // 文件指纹不符或实例不同时，主记录及客户端都不改。
        assert!(refresh_cc(home, &new, &home.join("other")).is_err());
        fs::write(&old, b"bad").unwrap();
        assert!(refresh().is_err());
        assert_eq!(read(&gemini), copy);
        fs::write(&old, b"old").unwrap();
        refresh().unwrap();
        let raw: String = db
            .query_row("SELECT server_config FROM mcp_servers", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&raw).unwrap(),
            server_template(Some(&new), home, false)
        );
        copy["mcpServers"][NAME]["command"] = json!(new);
        assert_eq!(read(&gemini), copy);
        assert_eq!(read(&agy)["mcpServers"][NAME]["command"], json!(old));
        assert!(!managed_copy(home, &agy, &new, home).unwrap());
        db.execute("UPDATE mcp_servers SET enabled_agy=1", [])
            .unwrap();
        refresh().unwrap();
        assert!(managed_copy(home, &agy, &new, home).unwrap());
        let updated = read(&agy);
        assert_eq!(updated["mcpServers"][NAME]["disabled"], true);
        assert_eq!(updated["mcpServers"][NAME]["command"], json!(new));
        let custom = updated.to_string().replace("--stdio", "--custom");
        fs::write(&agy, &custom).unwrap();
        refresh().unwrap();
        assert_eq!(fs::read_to_string(&agy).unwrap(), custom);
        assert!(!managed_copy(home, &agy, &new, home).unwrap());
    }

    #[test]
    fn manages_only_verified_entries_across_clients() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let crypto = CryptoService::new(home.join("key")).unwrap();
        for name in ["config.toml", ".claude.json", "mcp_config.json"] {
            let path = home.join(name);
            let run = |action, bin: &str| setup(&path, Some(Path::new(bin)), home, action, &crypto);
            let original = if name.ends_with("toml") {
                "# keep\n[mcp_servers.other]\ncommand = 'test'\n"
            } else {
                r#"{"secret":"keep","mcpServers":{"other":{"command":"test"}}}"#
            };
            fs::write(&path, original).unwrap();
            assert!(!run(Inspect, "first").unwrap().installed);
            run(Install, "first").unwrap();
            assert!(run(Inspect, "second").unwrap().outdated);
            run(Update, "second").unwrap();
            assert!(!run(Inspect, "second").unwrap().outdated);
            run(Uninstall, "second").unwrap();
            let text = fs::read_to_string(&path).unwrap();
            assert!(
                text.contains("keep") && text.contains("other") && !text.contains("myterminal")
            );
            run(Install, "second").unwrap();
            let custom = fs::read_to_string(&path)
                .unwrap()
                .replace("second", "custom");
            fs::write(&path, &custom).unwrap();
            assert!(run(Inspect, "first").unwrap().conflict);
            for action in [Install, Update, Uninstall] {
                assert!(run(action, "first").is_err());
            }
            assert_eq!(fs::read_to_string(&path).unwrap(), custom);
        }
    }

    #[test]
    fn installs_into_new_config_and_keeps_other_clients_separate() {
        let tmp = tempfile::tempdir().unwrap();
        let crypto = CryptoService::new(tmp.path().join("key")).unwrap();
        for name in ["config.toml", ".claude.json", "config/mcp_config.json"] {
            let path = tmp.path().join(name);
            let run = |action| {
                setup(
                    &path,
                    Some(Path::new("C:/应用/myterminal-cli.exe")),
                    tmp.path(),
                    action,
                    &crypto,
                )
            };
            assert!(!run(Inspect).unwrap().installed);
            assert!(!path.exists());
            assert!(run(Install).unwrap().installed);
            assert!(run(Inspect).unwrap().installed);
            assert!(!run(Uninstall).unwrap().installed);
            assert!(!run(Inspect).unwrap().conflict);
        }
    }

    #[test]
    fn startup_scan_isolates_clients_and_honors_custom_roots() {
        // 仅在子进程设置客户端目录，避免污染并行测试或触及真实用户目录。
        const FIXTURE: &str = "MYTERMINAL_TEST_REFRESH_HOME";
        let Some(root) = std::env::var_os(FIXTURE) else {
            let tmp = tempfile::tempdir().unwrap();
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .arg("commands::cli::mcp::tests::startup_scan_isolates_clients_and_honors_custom_roots")
                .arg("--exact")
                .env(FIXTURE, tmp.path())
                .env("CODEX_HOME", tmp.path().join("codex"))
                .env("CLAUDE_CONFIG_DIR", tmp.path().join("claude"))
                .status().unwrap();
            assert!(status.success());
            return;
        };
        use super::super::{refresh_clients, setup as skill};
        use SkillTarget::*;
        let temp = tempfile::tempdir_in(root).unwrap();
        let home = temp.path();
        let crypto = CryptoService::new(home.join("key")).unwrap();
        let new = Path::new("updated");
        let scan = || refresh_clients(home, new, Some(new), home, &crypto);
        let codex = config_path(home, Codex).unwrap();
        let claude = config_path(home, Claude).unwrap();
        assert_eq!(codex, home.parent().unwrap().join("codex/config.toml"));
        assert_eq!(claude, home.parent().unwrap().join("claude/.claude.json"));
        scan();
        assert!(!codex.exists() && !claude.exists() && !home.join(".agents").exists());
        for target in [Codex, Claude, Antigravity, Agents] {
            skill(
                home.to_owned(),
                target,
                Some("old".into()),
                Install,
                &crypto,
            )
            .unwrap();
        }
        for target in [Codex, Claude, Antigravity] {
            setup(
                &config_path(home, target).unwrap(),
                Some(Path::new("old")),
                home,
                Install,
                &crypto,
            )
            .unwrap();
        }
        let original = fs::read(&codex).unwrap();
        fs::write(&codex, "broken = [").unwrap();
        scan();
        assert_eq!(fs::read_to_string(&codex).unwrap(), "broken = [");
        for target in [Codex, Claude, Antigravity, Agents] {
            let state = skill(
                home.to_owned(),
                target,
                Some("updated".into()),
                Inspect,
                &crypto,
            )
            .unwrap();
            assert!(state.installed && !state.outdated);
        }
        for target in [Claude, Antigravity] {
            let state = setup(
                &config_path(home, target).unwrap(),
                Some(new),
                home,
                Inspect,
                &crypto,
            )
            .unwrap();
            assert!(state.installed && !state.outdated);
        }
        fs::write(&codex, original).unwrap();
        scan();
        let state = setup(&codex, Some(new), home, Inspect, &crypto).unwrap();
        assert!(state.installed && !state.outdated);
    }

    #[test]
    fn refresh_only_rewrites_verified_outdated_entries_for_this_data_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let crypto = CryptoService::new(home.join("key")).unwrap();
        for name in ["config.toml", ".claude.json", "mcp_config.json"] {
            let path = home.join(name);
            let run = |bin: &str, action| setup(&path, Some(Path::new(bin)), home, action, &crypto);
            run("current", Refresh).unwrap();
            assert!(!path.exists());
            run("old", Install).unwrap();
            let old = fs::read(&path).unwrap();
            setup(
                &path,
                Some(Path::new("current")),
                &home.join("dev"),
                Refresh,
                &crypto,
            )
            .unwrap();
            assert_eq!(fs::read(&path).unwrap(), old);
            run("current", Refresh).unwrap();
            let updated = fs::read_to_string(&path).unwrap();
            assert!(updated.contains("current"));
            assert!(!run("current", Inspect).unwrap().outdated);
            run("current", Refresh).unwrap();
            assert_eq!(fs::read_to_string(&path).unwrap(), updated);
            let custom = updated.replace("current", "edited");
            fs::write(&path, &custom).unwrap();
            run("next", Refresh).unwrap();
            assert_eq!(fs::read_to_string(&path).unwrap(), custom);
        }
    }

    #[test]
    fn antigravity_keeps_client_switch_across_rewrites_and_updates() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let crypto = CryptoService::new(home.join("key")).unwrap();
        for name in ["mcp_config.json", ".claude.json"] {
            let path = home.join(name);
            let run = |bin: &str, action| setup(&path, Some(Path::new(bin)), home, action, &crypto);
            let read =
                || serde_json::from_str::<Value>(&fs::read_to_string(&path).unwrap()).unwrap();
            run("old", Install).unwrap();
            let mut config = read();
            let server = &mut config["mcpServers"][NAME];
            server.as_object_mut().unwrap().remove("type");
            server["disabled"] = json!(false);
            fs::write(&path, config.to_string()).unwrap();
            if name == ".claude.json" {
                assert!(run("old", Inspect).unwrap().conflict);
                continue;
            }
            let state = run("old", Inspect).unwrap();
            assert!(state.installed && !state.outdated && !state.conflict);
            config["mcpServers"][NAME]["disabled"] = json!(true);
            fs::write(&path, config.to_string()).unwrap();
            run("new", Refresh).unwrap();
            let updated = read();
            assert_eq!(updated["mcpServers"][NAME]["disabled"], true);
            assert_eq!(updated["mcpServers"][NAME]["command"], "new");
            assert!(run("new", Inspect).unwrap().installed);
            for (key, value) in [
                ("disabled", json!("false")),
                ("type", json!("http")),
                ("command", json!("custom")),
                ("extra", json!(true)),
            ] {
                let mut edited = updated.clone();
                edited["mcpServers"][NAME][key] = value;
                fs::write(&path, edited.to_string()).unwrap();
                assert!(run("new", Inspect).unwrap().conflict);
                assert!(run("new", Uninstall).is_err());
                assert!(run("new", Update).is_err());
                assert_eq!(read(), edited);
            }
            fs::write(&path, updated.to_string()).unwrap();
            run("new", Uninstall).unwrap();
            assert!(read()["mcpServers"].get(NAME).is_none());
        }
    }

    #[test]
    fn legacy_runtime_requires_explicit_update_and_exact_template() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join(".myterminal-data");
        let home = root.as_path();
        let crypto = CryptoService::new(home.join("key")).unwrap();
        let dir = home.join("mcp-runtime");
        fs::create_dir(&dir).unwrap();
        let runtime = |body: &[u8]| {
            let file = dir.join(format!(
                "myterminal-cli-{:x}{}",
                Sha256::digest(body),
                std::env::consts::EXE_SUFFIX
            ));
            fs::write(&file, body).unwrap();
            file
        };
        let old = runtime(b"old");
        let new = runtime(b"new");
        for name in ["config.toml", ".claude.json", "mcp_config.json"] {
            let path = home.join(name);
            let run = |action| setup(&path, Some(&new), home, action, &crypto);
            let original = setup(&path, Some(&old), home, Inspect, &crypto)
                .unwrap()
                .content;
            // 复现旧版 Antigravity 的无凭据、无 type 且显式启用的实际配置。
            let original = if name == "mcp_config.json" {
                let mut doc: Value = serde_json::from_str(&original).unwrap();
                doc["mcpServers"][NAME]
                    .as_object_mut()
                    .unwrap()
                    .remove("type");
                doc["mcpServers"][NAME]["disabled"] = json!(false);
                doc.to_string()
            } else {
                original
            };
            fs::write(&path, &original).unwrap();
            let state = run(Inspect).unwrap();
            assert!(state.outdated && !state.installed && !state.conflict);
            run(Refresh).unwrap();
            assert!(run(Uninstall).is_err() && run(Install).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), original);
            for changed in [
                original.replace("latest", "custom"),
                original.replace("--stdio", "--other"),
            ] {
                fs::write(&path, changed).unwrap();
                assert!(run(Inspect).unwrap().conflict && run(Update).is_err());
            }
            fs::write(&path, &original).unwrap();
            fs::write(&old, b"bad").unwrap();
            assert!(run(Inspect).unwrap().conflict && run(Update).is_err());
            fs::write(&old, b"old").unwrap();
            assert!(run(Update).unwrap().installed);
            let state = run(Inspect).unwrap();
            assert!(state.installed && !state.outdated && !state.conflict);
            run(Uninstall).unwrap();
        }
    }

    #[test]
    fn refuses_malformed_or_concurrently_changed_configs() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("client.json");
        let crypto = CryptoService::new(tmp.path().join("key")).unwrap();
        for input in [
            "{",
            r#"{"mcpServers":{},"mcpServers":{}}"#,
            r#"{"mcpServers":{"myterminal":{}}}"#,
        ] {
            fs::write(&path, input).unwrap();
            assert!(setup(&path, Some(&path), tmp.path(), Install, &crypto).is_err());
            assert!(save(&path, Some("{}"), "new").is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), input);
        }
    }
}
