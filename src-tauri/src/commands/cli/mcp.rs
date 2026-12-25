//! 只管理用户级配置中的 myterminal 服务，保留其他服务、凭据以及 TOML 注释。
use super::{ownership, SkillAction, SkillTarget};
use crate::{
    agent_bridge::resolve_durable_mcp_cli_executable, crypto::CryptoService, error::AppError,
    state::AppState,
};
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
    Ok(format!("{:x}", hash.finalize()))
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

fn setup(
    path: &Path,
    cli: Option<&Path>,
    data: &Path,
    action: SkillAction,
    crypto: &CryptoService,
) -> Result<McpSetup, AppError> {
    let codex = path.extension().is_some_and(|v| v == "toml");
    let mut desired = json!({"command":cli,"args":["mcp","--stdio"],"env":{"MYTERMINAL_DATA_DIR":data,"MYTERMINAL_BRIDGE_SELECTION":"latest"}});
    if !codex {
        desired["type"] = json!("stdio");
    }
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
    if let Some(mut current) = existing.clone() {
        let tag = current
            .get_mut("env")
            .and_then(Value::as_object_mut)
            .and_then(|env| env.remove(OWNER));
        let proof = tag
            .as_ref()
            .and_then(Value::as_str)
            .and_then(|v| crypto.decrypt_local(v).ok());
        installed = proof.as_deref() == Some(&fingerprint(path, &current)?);
        outdated = installed && cli.is_some() && current != desired;
    }
    let conflict = existing.is_some() && !installed;
    if !matches!(action, SkillAction::Inspect) {
        let entry = match action {
            SkillAction::Uninstall if installed => None,
            SkillAction::Install | SkillAction::Update
                if cli.is_some()
                    && (matches!(action, SkillAction::Install) && existing.is_none()
                        || matches!(action, SkillAction::Update) && installed) =>
            {
                desired["env"][OWNER] = json!(crypto.encrypt_local(&fingerprint(path, &desired)?)?);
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
        content,
    })
}

/// 只返回 MyTerminal 的示例和状态，不将其他 MCP 服务或客户端密钥传给前端。
#[tauri::command]
pub fn mcp_setup(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    target: SkillTarget,
    action: SkillAction,
) -> Result<McpSetup, String> {
    let home = app.path().home_dir().map_err(|e| e.to_string())?;
    let path = config_path(&home, target)?;
    setup(
        &path,
        resolve_durable_mcp_cli_executable().as_deref(),
        state.storage.data_dir_path(),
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
