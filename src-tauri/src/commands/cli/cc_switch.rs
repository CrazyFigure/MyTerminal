//! CC Switch 的本地 Skill 主文件和客户端副本独立于 MyTerminal 的安装记录。
//! 正式版启动或用户手动确认后更新已核验的副本，不生成归属凭据，不接管卸载权。
use super::*;
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{File, OpenOptions},
    io::{Read, Seek, Write},
};

const CLIENTS: [(&str, SkillTarget); 4] = [
    ("codex", SkillTarget::Codex),
    ("claude", SkillTarget::Claude),
    ("antigravity", SkillTarget::Antigravity),
    ("agents", SkillTarget::Agents),
];

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub(crate) clients: BTreeMap<&'static str, &'static str>,
    pub(crate) targets: Vec<&'static str>,
    pub(crate) revision: Option<String>,
}

fn refused() -> AppError {
    AppError::Validation("CC Switch Skill changed or unsupported. Check again.".into())
}

/// CC Switch 对单文件目录按相对路径、零字节、原始内容、零字节计算摘要。
fn content_hash(text: &str) -> String {
    format!(
        "{:x}",
        Sha256::digest(format!("SKILL.md\0{text}\0").as_bytes())
    )
}

/// 仅接受旧发行模板或当前模板，换行符差异不视为用户修改。安装凭据不复制到第三方。
fn body(text: &str) -> &str {
    text.strip_suffix(" -->\n")
        .and_then(|t| t.rsplit_once("\n<!-- myterminal-skill-v1 "))
        .filter(|(_, token)| {
            !token.is_empty()
                && token
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b))
        })
        .map_or(text, |(body, _)| body)
}
fn known(text: &str, exe: &str, latest: &str) -> bool {
    let normalized = body(text).replace("\r\n", "\n");
    if normalized == latest.replace("\r\n", "\n") {
        return true;
    }
    let original = normalized.replace(&format!("`{exe}`"), "`myterminal-cli`");
    // v1.1.5 至 v1.1.8 随包模板的 LF 摘要。后续仅在模板变更时追加旧版。
    matches!(
        format!("{:x}", Sha256::digest(original.as_bytes())).as_str(),
        "65c0a3431821069139b1e13f1e52627ab3ac8187e911c1e734c8b5cdf891a0ef"
            | "4dd52fca3161ac64b2e7dd69726d44470cda9d9513851f0d2c7e422972399708"
            | "6d54ace596ae0e0ac3d229e5f8eb692bd6a80ef10aa554d9056fdf8518b39c6f"
            | "6539459dcb62b10c33f1e595befcc44e60ada39d7ec0deca25cba834163ce17f"
    )
}

struct CopyFile {
    file: File,
    old: String,
}
impl CopyFile {
    /// 限制为已存在的普通单文件 Skill，拒绝目录联接、硬链接和重解析点。
    fn open(path: &Path, depth: usize, write: bool) -> Result<Self, AppError> {
        for dir in path.ancestors().skip(1).take(depth) {
            ownership::directory_id(dir)?;
        }
        if fs::read_dir(path.parent().ok_or_else(refused)?)?.count() != 1 {
            return Err(refused());
        }
        let mut opts = OpenOptions::new();
        opts.read(true).write(write);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            opts.custom_flags(windows::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT.0);
            if write {
                opts.share_mode(0);
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let file = opts.open(path)?;
        ownership::identity(&file)?;
        let mut old = String::new();
        (&file).take(131073).read_to_string(&mut old)?;
        if old.len() > 131072 {
            return Err(refused());
        }
        Ok(Self { file, old })
    }
    fn replace(&mut self, new: Option<&str>) -> std::io::Result<()> {
        let data = new.unwrap_or(&self.old).as_bytes();
        self.file.rewind()?;
        self.file.write_all(data)?;
        self.file.set_len(data.len() as u64)?;
        self.file.sync_all()
    }
}

fn db_error(_: rusqlite::Error) -> AppError {
    refused()
}

/// 两类同步都只打开已存在的默认数据库，不创建或迁移 CC Switch 数据。
pub(super) fn database(home: &Path, write: bool) -> Result<Option<Connection>, AppError> {
    let root = home.join(".cc-switch");
    let db = root.join("cc-switch.db");
    if !db.try_exists()? {
        return Ok(None);
    }
    ownership::directory_id(&root)?;
    let meta = fs::symlink_metadata(&db)?;
    if ownership::linked(&meta) || !meta.is_file() {
        return Err(refused());
    }
    ownership::identity(&File::open(&db)?)?;
    let flags = if write {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let conn = Connection::open_with_flags(&db, flags).map_err(db_error)?;
    conn.busy_timeout(std::time::Duration::from_millis(900))
        .map_err(db_error)?;
    conn.execute_batch("PRAGMA trusted_schema=OFF")
        .map_err(db_error)?;
    Ok(Some(conn))
}

/// 只读取本地 myterminal 记录，不导入其他仓库、客户端或账户配置。
fn inspect_cc(
    home: &Path,
    exe: &str,
    report: &mut Report,
    confirm: Option<&str>,
    production: bool,
) -> Result<(), AppError> {
    let write = confirm.is_some();
    if write && !production {
        return Err(refused());
    }
    let Some(mut conn) = database(home, write)? else {
        return Ok(());
    };
    let root = home.join(".cc-switch");
    let tx = conn
        .transaction_with_behavior(if write {
            TransactionBehavior::Immediate
        } else {
            TransactionBehavior::Deferred
        })
        .map_err(db_error)?;
    let row=tx.query_row("SELECT description,content_hash,enabled_codex,enabled_claude,enabled_agy FROM skills
        WHERE id='local:myterminal' AND directory='myterminal' AND name='myterminal' AND coalesce(repo_owner,'')='' AND coalesce(repo_name,'')=''",[],|r|
        Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,[r.get::<_,bool>(2)?,r.get(3)?,r.get(4)?]))).optional().map_err(db_error)?;
    let Some((description, hash, enabled)) = row else {
        return Ok(());
    };
    let latest = template(Some(exe));
    let desc = latest
        .lines()
        .find_map(|s| s.strip_prefix("description: "))
        .ok_or_else(refused)?;
    let master = CopyFile::open(&root.join("skills/myterminal/SKILL.md"), 3, write)?;
    if content_hash(&master.old) != hash || !known(&master.old, exe, &latest) {
        return Err(refused());
    }
    let mut files = Vec::new();
    let mut version = Sha256::new();
    version.update(format!("{hash}:{description}:{enabled:?}:{latest}"));
    let outdated = master.old != latest || description != desc;
    report
        .clients
        .insert("ccSwitch", if outdated { "outdated" } else { "current" });
    if outdated {
        report.targets.push("ccSwitch");
    }
    for ((name, target), active) in CLIENTS.into_iter().zip(enabled) {
        // 只同步启用且仍与主文件逐字节相同的副本。独立安装的凭据留给原安装流程维护。
        if !active || report.clients.get(name) != Some(&"conflict") {
            continue;
        }
        let (path, depth) = skill_path(home, target);
        let Ok(copy) = CopyFile::open(&path, depth, write) else {
            continue;
        };
        if copy.old == latest {
            report.clients.insert(name, "external");
        } else if copy.old == master.old {
            version.update(name);
            version.update(ownership::identity(&copy.file)?);
            report.clients.insert(name, "copyOutdated");
            report.targets.push(name);
            files.push(copy);
        }
    }
    if report.targets.is_empty() || !production {
        return Ok(());
    }
    version.update(ownership::identity(&master.file)?);
    let revision = format!("{:x}", version.finalize());
    let Some(expected) = confirm else {
        report.revision = Some(revision);
        return Ok(());
    };
    if expected != revision {
        return Err(refused());
    }
    if master.old != latest {
        files.push(master);
    }
    // 先在事务内更新单行，所有文件均已打开并复核。写入或提交失败时按原句柄恢复原文。
    let changed = tx
        .execute(
            "UPDATE skills SET description=?1,content_hash=?2,updated_at=?3
        WHERE id='local:myterminal' AND content_hash=?4",
            rusqlite::params![
                desc,
                content_hash(&latest),
                chrono::Utc::now().timestamp(),
                hash
            ],
        )
        .map_err(db_error)?;
    if changed != 1 {
        return Err(refused());
    }
    let mut touched = 0;
    let result = (|| -> Result<(), AppError> {
        for file in &mut files {
            touched += 1;
            file.replace(Some(&latest))?;
        }
        tx.commit().map_err(db_error)
    })();
    if result.is_err() {
        let mut failed = false;
        for file in files[..touched].iter_mut().rev() {
            failed |= file.replace(None).is_err();
        }
        if failed {
            return Err(AppError::Validation(
                "CC Switch rollback incomplete; check Skill files".into(),
            ));
        }
    }
    result?;
    report.revision = Some(revision);
    Ok(())
}

fn scan(
    home: &Path,
    exe: &str,
    crypto: &CryptoService,
    confirm: Option<&str>,
    production: bool,
) -> Result<Report, AppError> {
    let mut report = Report::default();
    for (name, target) in CLIENTS {
        let status = match setup(
            home.to_path_buf(),
            target,
            Some(exe.into()),
            SkillAction::Inspect,
            crypto,
        ) {
            Ok(s) if s.outdated => "outdated",
            Ok(s) if s.installed => "current",
            Ok(s) if !s.conflict => "missing",
            _ => "conflict",
        };
        report.clients.insert(name, status);
    }
    let mut cc = Report {
        clients: report.clients.clone(),
        ..Report::default()
    };
    match inspect_cc(home, exe, &mut cc, confirm, production) {
        Err(e) if confirm.is_some() => Err(e),
        Err(_) => {
            report.clients.insert("ccSwitch", "conflict");
            Ok(report)
        }
        Ok(()) if confirm.is_some() && cc.revision.is_none() => Err(refused()),
        Ok(()) => Ok(cc),
    }
}

/// 仅由正式版启动任务调用。写入前再次核验预览，避免覆盖扫描期间的改动。
pub(super) fn refresh_skill(
    home: &Path,
    exe: &str,
    crypto: &CryptoService,
) -> Result<(), AppError> {
    if let Some(revision) = scan(home, exe, crypto, None, true)?.revision {
        scan(home, exe, crypto, Some(&revision), true)?;
    }
    Ok(())
}

/// 桌面和 CLI 使用同一预览。确认时仅接受预览指纹，路径、模板和启用列表全部重新读取。
pub(crate) fn run(
    app: &tauri::AppHandle,
    crypto: &CryptoService,
    confirm: Option<&str>,
) -> Result<Report, AppError> {
    let _guard = SETUP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let home = app.path().home_dir().map_err(|_| refused())?;
    let cli = resolve_cli_executable()
        .filter(|p| p.is_file() && p.is_absolute())
        .ok_or_else(refused)?;
    let production = can_refresh(
        cfg!(debug_assertions),
        tauri::is_dev(),
        &app.config().identifier,
    );
    let exe = cli.to_string_lossy();
    let report = scan(&home, &exe, crypto, confirm, production)?;
    if confirm.is_some() {
        return scan(&home, &exe, crypto, None, production);
    }
    Ok(report)
}

#[tauri::command(async)]
pub fn skill_status(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    revision: Option<String>,
) -> Result<Report, String> {
    run(&app, &state.crypto, revision.as_deref()).map_err(String::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    const EXE: &str = "C:/MyTerminal/myterminal-cli.exe";

    // 模拟 CC Switch 复制带安装记录的单文件 Skill，数据库仅包含测试行。
    fn fixture() -> (tempfile::TempDir, CryptoService, Connection, String) {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let key = CryptoService::new(home.join("key")).unwrap();
        let old = format!(
            "{}\n<!-- myterminal-skill-v1 YWJj -->\n",
            template(Some(EXE))
        );
        for base in [".cc-switch", ".claude", ".gemini/config"] {
            let path = home.join(base).join("skills/myterminal");
            fs::create_dir_all(&path).unwrap();
            fs::write(path.join("SKILL.md"), &old).unwrap();
        }
        let db = Connection::open(home.join(".cc-switch/cc-switch.db")).unwrap();
        db.execute_batch("CREATE TABLE skills(id TEXT PRIMARY KEY, name TEXT, directory TEXT,repo_owner TEXT,repo_name TEXT,
            description TEXT,content_hash TEXT,updated_at INTEGER,enabled_codex INTEGER,enabled_claude INTEGER,enabled_agy INTEGER)").unwrap();
        db.execute("INSERT INTO skills VALUES('local:myterminal','myterminal','myterminal',NULL,NULL,'old',?1,0,0,1,1)",[content_hash(&old)]).unwrap();
        (dir, key, db, old)
    }

    #[test]
    fn startup_refresh_is_idempotent_and_preserves_custom_skills() {
        let (dir, key, db, _) = fixture();
        let home = dir.path();
        let custom = home.join(".claude/skills/myterminal/SKILL.md");
        fs::write(&custom, "custom").unwrap();
        refresh_skill(home, EXE, &key).unwrap();
        let latest = template(Some(EXE));
        for base in [".cc-switch", ".gemini/config"] {
            assert_eq!(
                fs::read_to_string(home.join(base).join("skills/myterminal/SKILL.md")).unwrap(),
                latest
            );
        }
        let version = || {
            db.query_row("PRAGMA data_version", [], |r| r.get::<_, i64>(0))
                .unwrap()
        };
        let before = version();
        refresh_skill(home, EXE, &key).unwrap();
        assert_eq!(version(), before);
        assert_eq!(fs::read_to_string(custom).unwrap(), "custom");
    }

    #[test]
    fn sync_updates_only_enabled_identical_copies_and_metadata() {
        let (dir, key, db, old) = fixture();
        let home = dir.path();
        db.execute("UPDATE skills SET enabled_agy=0", []).unwrap();
        let inspect = || scan(home, EXE, &key, None, true).unwrap();
        let plan = inspect();
        assert_eq!(plan.targets, ["ccSwitch", "claude"]);
        assert_eq!(plan.clients["claude"], "copyOutdated");
        assert!(scan(home, EXE, &key, None, false)
            .unwrap()
            .revision
            .is_none());
        assert!(scan(home, EXE, &key, plan.revision.as_deref(), false).is_err());
        scan(home, EXE, &key, plan.revision.as_deref(), true).unwrap();
        let latest = template(Some(EXE));
        for base in [".cc-switch", ".claude"] {
            assert_eq!(
                fs::read_to_string(home.join(base).join("skills/myterminal/SKILL.md")).unwrap(),
                latest
            );
        }
        assert_eq!(
            fs::read_to_string(home.join(".gemini/config/skills/myterminal/SKILL.md")).unwrap(),
            old
        );
        let (desc, hash, agy): (String, String, bool) = db
            .query_row(
                "SELECT description,content_hash,enabled_agy FROM skills",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert!(!agy);
        assert_eq!(hash, content_hash(&latest));
        assert!(
            latest.contains(&format!("description: {desc}\n"))
                || latest.contains(&format!("description: {desc}\r\n"))
        );
        let after = inspect();
        assert_eq!(after.clients["claude"], "external");
        assert_eq!(after.clients["ccSwitch"], "current");
        assert!(after.revision.is_none());
    }

    #[test]
    fn changed_copy_cancels_stale_confirmation_and_skips_custom_files() {
        let (dir, key, _db, old) = fixture();
        let home = dir.path();
        let before = scan(home, EXE, &key, None, true).unwrap();
        let path = home.join(".claude/skills/myterminal/SKILL.md");
        fs::write(&path, "custom").unwrap();
        assert!(scan(home, EXE, &key, before.revision.as_deref(), true).is_err());
        assert_eq!(
            fs::read_to_string(home.join(".cc-switch/skills/myterminal/SKILL.md")).unwrap(),
            old
        );
        let next = scan(home, EXE, &key, None, true).unwrap();
        assert_eq!(next.targets, ["ccSwitch", "antigravity"]);
        scan(home, EXE, &key, next.revision.as_deref(), true).unwrap();
        assert_eq!(fs::read_to_string(path).unwrap(), "custom");
    }

    #[test]
    fn custom_master_even_with_matching_database_hash_is_protected() {
        let (dir, key, db, _) = fixture();
        let home = dir.path();
        fs::write(home.join(".cc-switch/skills/myterminal/SKILL.md"), "custom").unwrap();
        db.execute(
            "UPDATE skills SET content_hash=?1",
            [content_hash("custom")],
        )
        .unwrap();
        let report = scan(home, EXE, &key, None, true).unwrap();
        assert_eq!(report.clients["ccSwitch"], "conflict");
        assert!(report.revision.is_none());
    }
}
