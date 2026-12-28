//! 在入队和批准时复用同一套类型校验。最终保存交给桌面命令，保留保活、同步和隧道生命周期。
use super::*;
use crate::models::FavoriteCommand;

pub(super) enum Change {
    Settings(AppSettings),
    Local(LocalTerminalSettings, String),
    Favorites(Vec<FavoriteCommand>, String),
    Connection(ConnectionProfile),
    NewTunnel(TunnelOpenRequest),
    EditTunnel(TunnelUpdateRequest),
    Action,
}

fn decode<T: DeserializeOwned>(value: Value) -> Result<T, AppError> {
    // serde 的类型错误可能带出原始字符串，不能直接透传。
    serde_json::from_value(value)
        .map_err(|_| invalid("invalid field type or missing required field"))
}

fn required(row: &Value, key: &str) -> Result<(), AppError> {
    if row[key].as_str().is_some_and(|s| !s.trim().is_empty()) {
        Ok(())
    } else {
        Err(invalid(&format!("{key} required")))
    }
}

impl Change {
    pub(super) fn build(op: &Operation, mut doc: Value) -> Result<Self, AppError> {
        let add = op.verb == "add";
        let delete = op.verb == "delete";
        let mut row = if add {
            json!({})
        } else {
            op.target(&doc)?.clone()
        };
        if matches!(op.verb.as_str(), "start" | "stop")
            || delete && matches!(op.resource.as_str(), "connection" | "tunnel")
        {
            return Ok(Self::Action);
        }
        for (k, v) in op.patch.as_object().unwrap() {
            row[k] = v.clone()
        }
        match op.resource.as_str() {
            "connection" => {
                // 只复用主机登录凭据，跳板和代理凭据不能通过引用移到普通字段。
                if let Some(source) = op.patch.get("credentialFrom") {
                    let src = find(
                        &doc,
                        source
                            .as_str()
                            .ok_or_else(|| invalid("credentialFrom requires ID"))?,
                    )?;
                    for key in [
                        "authMethod",
                        "password",
                        "privateKeyPath",
                        "privateKeyText",
                        "passphrase",
                    ] {
                        row[key] = src[key].clone();
                    }
                } else if add {
                    return Err(invalid(
                        "credentialFrom required; use connection import --stdin for new passwords",
                    ));
                }
                // 跳板按引用顺序复制单跳认证信息，不递归展开来源的路由。
                if let Some(ids) = op.patch.get("jumpVia") {
                    let ids = ids
                        .as_array()
                        .ok_or_else(|| invalid("jumpVia requires SSH IDs"))?;
                    let mut hops = Vec::new();
                    for id in ids {
                        let id = id.as_str().ok_or_else(|| invalid("invalid jump ID"))?;
                        let source = find(&doc, id)?;
                        if source["protocol"] != "ssh"
                            || id == op.id
                            || hops.iter().any(|h: &Value| h["id"] == id)
                        {
                            return Err(invalid("expected distinct SSH jump hosts"));
                        }
                        hops.push(source.clone());
                    }
                    row["jumpHosts"] = Value::Array(hops);
                }
                if let Some(source) = op.patch.get("proxyFrom") {
                    row["proxy"] = if source.is_null() {
                        json!({})
                    } else {
                        find(
                            &doc,
                            source
                                .as_str()
                                .ok_or_else(|| invalid("proxyFrom requires ID or null"))?,
                        )?["proxy"]
                            .clone()
                    };
                }
                if row["protocol"] == "rdp"
                    && (op.patch.get("jumpVia").is_some() || op.patch.get("proxyFrom").is_some())
                {
                    return Err(invalid("RDP does not support SSH routing"));
                }
                if add && row["protocol"] == "rdp" && row.get("port").is_none() {
                    row["port"] = json!(3389)
                }
                let mut profile: ConnectionProfile = decode(row)?;
                commands::connections::normalize_connection_protocol_fields(&mut profile)?;
                commands::connections::validate_connection_profile(&profile)?;
                return Ok(Self::Connection(profile));
            }
            "tunnel" => {
                let record: crate::models::TunnelRecord = decode(row.clone())?;
                commands::validate_tunnel_fields(&record)?;
                return if add {
                    decode(row).map(Self::NewTunnel)
                } else {
                    decode(row).map(Self::EditTunnel)
                };
            }
            "settings" | "local" | "bridge" | "sync" => {
                if let Some(key) = op.section() {
                    doc[key] = row
                } else {
                    doc = row
                }
                if op.resource != "local" {
                    return decode(doc).map(Self::Settings);
                }
            }
            _ => {
                let id = if add {
                    uuid::Uuid::new_v4().to_string()
                } else {
                    op.id.clone()
                };
                if op.resource == "preset" && id == "shell" {
                    return Err(invalid("built-in shell is required"));
                }
                if !delete {
                    row["id"] = json!(id);
                    match op.resource.as_str() {
                        "profile" => {
                            required(&row, "cwd")?;
                            let local: LocalTerminalSettings = decode(doc.clone())?;
                            if let Some(cmd) = row["command"].as_str() {
                                if local.resolve_startup_command(cmd) != cmd {
                                    return Err(invalid("unknown startup command"));
                                }
                            }
                        }
                        "favorite" => {
                            required(&row, "command")?;
                            let now = now_rfc3339();
                            if add {
                                row["createdAt"] = json!(now)
                            }
                            row["updatedAt"] = json!(now);
                        }
                        _ => {
                            required(&row, "name")?;
                            required(&row, "command")?;
                        }
                    }
                }
                let rows = if let Some(key) = op.section() {
                    if doc[key].is_null() {
                        doc[key] = json!([])
                    }
                    &mut doc[key]
                } else {
                    &mut doc
                };
                let rows = rows
                    .as_array_mut()
                    .ok_or_else(|| invalid("invalid collection"))?;
                if add {
                    rows.push(row)
                } else if delete {
                    rows.retain(|r| r["id"] != id)
                } else if let Some(old) = rows.iter_mut().find(|r| r["id"] == id) {
                    *old = row
                }
                if op.resource == "favorite" {
                    return Ok(Self::Favorites(decode(doc)?, id));
                }
                if add {
                    return Ok(Self::Local(decode(doc)?, id));
                }
            }
        }
        let mut local: LocalTerminalSettings = decode(doc)?;
        if !local.default_shell_id.is_empty()
            && !local.shells.iter().any(|s| {
                s.id == local.default_shell_id && s.enabled && !s.command.trim().is_empty()
            })
        {
            if op.resource == "shell" && op.id == local.default_shell_id {
                local.default_shell_id.clear()
            } else if op.patch.get("defaultShellId").is_some() {
                return Err(invalid("default shell must exist and be enabled"));
            }
        }
        Ok(Self::Local(local, op.id.clone()))
    }

    pub(super) fn save(self, app: &AppHandle, op: &Operation) -> Result<String, String> {
        let state = app.state::<AppState>();
        let id = op.id.clone();
        match self {
            Self::Settings(settings) => {
                commands::save_app_settings(app.clone(), state, settings)?;
            }
            Self::Local(settings, id) => {
                commands::save_local_terminal_settings(state, settings)?;
                return Ok(id);
            }
            Self::Favorites(items, id) => {
                commands::save_favorite_commands(state, items)?;
                return Ok(id);
            }
            Self::Connection(profile) => {
                return Ok(commands::connections::create_connection(state, profile)?.id)
            }
            Self::NewTunnel(request) => return Ok(commands::open_tunnel(state, request)?.id),
            Self::EditTunnel(request) => return Ok(commands::update_tunnel(state, request)?.id),
            Self::Action => match (op.resource.as_str(), op.verb.as_str()) {
                ("connection", "delete") => {
                    commands::connections::delete_connection(state, id.clone())?;
                }
                ("tunnel", "start") => {
                    commands::start_tunnel(state, id.clone())
                        .map_err(|_| "tunnel start failed; check desktop")?;
                }
                ("tunnel", "stop") => {
                    commands::close_tunnel(state, id.clone())?;
                }
                ("tunnel", "delete") => {
                    commands::delete_tunnel(state, id.clone())?;
                }
                _ => return Err("unsupported action".into()),
            },
        }
        Ok(id)
    }
}
