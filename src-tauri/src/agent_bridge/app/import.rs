//! 密码批量导入仅追加连接，不接受外部 ID、私钥或内嵌跳板凭据。
use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Entry {
    name: String,
    group_path: Option<String>,
    protocol: Option<String>,
    host: String,
    port: Option<u16>,
    username: String,
    password: String,
    #[serde(default)]
    jump_via: Vec<String>,
}

/// 两端独立限制输入规模。反序列化异常可能含有原文，只报告固定错误。
fn parse(raw: &str) -> Result<Vec<Entry>, AppError> {
    if raw.len() > 65536 {
        return Err(invalid("max 64 KiB"));
    }
    let rows: Vec<Entry> = serde_json::from_str(raw)
        .map_err(|_| invalid("invalid connection import JSON or fields"))?;
    if !(1..=64).contains(&rows.len()) {
        return Err(invalid("expected 1..64 connections"));
    }
    for (index, row) in rows.iter().enumerate() {
        let protocol = row.protocol.as_deref().unwrap_or("ssh");
        if !matches!(protocol, "ssh" | "rdp")
            || row.port == Some(0)
            || [&row.name, &row.host, &row.username, &row.password]
                .iter()
                .any(|s| s.trim().is_empty())
            || row.jump_via.len() > 8
            || (protocol == "rdp" && !row.jump_via.is_empty())
            || row
                .jump_via
                .iter()
                .enumerate()
                .any(|(i, id)| id.trim().is_empty() || row.jump_via[..i].contains(id))
        {
            return Err(invalid(&format!("invalid connection at row {}", index + 1)));
        }
    }
    Ok(rows)
}

/// CLI 发送前校验，不导出可打印的凭据对象。
pub fn validate_import(raw: &str) -> Result<(), AppError> {
    parse(raw).map(drop)
}

/// 保留密码原文，跳板只复制已保存的单跳认证字段，不继承其代理或其他跳板。
fn build(raw: &str, current: &[ConnectionProfile]) -> Result<Vec<ConnectionProfile>, AppError> {
    let mut added = Vec::new();
    for (index, row) in parse(raw)?.into_iter().enumerate() {
        let protocol = row.protocol.as_deref().unwrap_or("ssh");
        let port = row
            .port
            .unwrap_or(if protocol == "rdp" { 3389 } else { 22 });
        let mut profile: ConnectionProfile = serde_json::from_value(json!({
            "name": row.name.trim(), "groupPath":row.group_path.as_deref().map(str::trim),
            "host":row.host.trim(), "protocol":protocol, "port":port,
            "username":row.username.trim(), "password":row.password
        }))
        .map_err(|_| invalid("invalid connection"))?;
        if current.iter().chain(&added).any(|other| {
            (other.name.trim() == profile.name
                && other.group_path.as_deref().unwrap_or("").trim()
                    == profile.group_path.as_deref().unwrap_or(""))
                || (other.protocol == profile.protocol
                    && other.host.trim().eq_ignore_ascii_case(&profile.host)
                    && other.port == profile.port
                    && other.username.trim() == profile.username)
        }) {
            return Err(invalid(&format!(
                "duplicate connection at row {}",
                index + 1
            )));
        }
        for id in row.jump_via {
            let hop = current
                .iter()
                .find(|c| c.id == id && c.protocol == "ssh")
                .ok_or_else(|| invalid(&format!("unknown SSH jump at row {}", index + 1)))?;
            profile
                .jump_hosts
                .push(serde_json::from_value(json!(hop)).map_err(|_| invalid("invalid SSH jump"))?);
        }
        commands::connections::normalize_connection_protocol_fields(&mut profile)?;
        commands::connections::validate_connection_profile(&profile)?;
        added.push(profile);
    }
    Ok(added)
}

impl Pending {
    /// 预览复用连接读取白名单。审批队列不保存明文输入或解密后的连接。
    pub(super) fn prepare_import(
        raw: &str,
        current: &[ConnectionProfile],
        crypto: &CryptoService,
    ) -> Result<Self, AppError> {
        let op = Operation {
            resource: "connection".into(),
            verb: "import".into(),
            id: String::new(),
            selector: String::new(),
            patch: json!({}),
        };
        let targets = build(raw, current)?
            .iter()
            .map(|profile| {
                // 新连接的最终 ID 由保存时生成，预览不显示临时 ID。
                let mut target = op.project(&json!(profile))?;
                target.as_object_mut().unwrap().remove("id");
                Ok::<_, AppError>(target)
            })
            .collect::<Result<Vec<_>, _>>()?;
        let preview = serde_json::to_string_pretty(
            &json!({"action":"import","warning":"将新增密码连接，请核对主机、账号及跳板。","targets":targets}),
        )?;
        Ok(Self {
            op,
            preview,
            digest: digest(&json!(current)),
            encrypted_import: Some(crypto.encrypt_local(raw)?),
        })
    }

    /// 当前配置与审批时不一致时整批拒绝，防止跳板凭据被替换。
    pub(super) fn rebuild_import(
        &self,
        current: &[ConnectionProfile],
        crypto: &CryptoService,
        payload: &str,
    ) -> Result<Vec<ConnectionProfile>, AppError> {
        if self.digest != digest(&json!(current)) {
            return Err(invalid("configuration changed; review again"));
        }
        build(&crypto.decrypt_local(payload)?, current)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_bad_rows_duplicates_and_ambiguous_routes_without_echo() {
        let valid =
            json!({"name":"demo","host":"demo.test","username":"me","password":"fixture-private"});
        let saved = build(&json!([valid]).to_string(), &[]).unwrap();
        assert_eq!(saved[0].port, 22);
        assert!(build(&json!([valid]).to_string(), &saved).is_err());
        for patch in [
            json!({"port":0}),
            json!({"password":" "}),
            json!({"name":"second"}),
            json!({"host":"another.test"}),
            json!({"name":"other","host":"other.test","jumpVia":["missing"]}),
            json!({"jumpVia":["x","x"]}),
            json!({"protocol":"rdp","jumpVia":["x"]}),
            json!({"id":"override"}),
            json!({"credentialFrom":"other"}),
            json!({"port":"fixture-private"}),
            json!({"privateKeyText":"fixture-private"}),
        ] {
            let mut bad = valid.clone();
            bad.as_object_mut()
                .unwrap()
                .extend(patch.as_object().unwrap().clone());
            let error = build(&json!([valid, bad]).to_string(), &[]).unwrap_err();
            assert!(!error.to_string().contains("fixture-private"));
        }
        assert!(validate_import("[]").is_err());
        assert!(validate_import(&" ".repeat(65537)).is_err());
        assert!(validate_import(&json!(vec![valid; 65]).to_string()).is_err());
    }

    #[test]
    fn encrypted_pending_rejects_changed_jump_and_hides_passwords() {
        let dir = tempfile::tempdir().unwrap();
        let crypto = CryptoService::new(dir.path().join("key")).unwrap();
        let mut current=build(r#"[{"name":"jump","host":"jump.test","username":"me","password":"fixture-private-hop"}]"#,&[]).unwrap();
        let raw=json!([{"name":"target","host":"target.test","username":"me","password":"fixture-private","jumpVia":[current[0].id]}]).to_string();
        let pending = Pending::prepare_import(&raw, &current, &crypto).unwrap();
        assert!(!format!("{pending:?}").contains("fixture-private"));
        assert!(pending.preview.contains("jump.test") && pending.preview.contains("target.test"));
        current[0].password = "changed".into();
        assert!(pending
            .rebuild_import(
                &current,
                &crypto,
                pending.encrypted_import.as_ref().unwrap()
            )
            .is_err());
    }
}
