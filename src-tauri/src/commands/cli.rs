//! CLI 接入使用随应用更新的可执行文件。MCP 长驻进程仍使用独立的指纹副本。
pub mod mcp;
mod ownership;

use crate::{
    agent_bridge::resolve_cli_executable, crypto::CryptoService, error::AppError, state::AppState,
};
use serde::{Deserialize, Serialize};
use std::{fs, path::PathBuf};
use tauri::Manager;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SkillTarget {
    Codex,
    Claude,
    Antigravity,
    Agents,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SkillAction {
    Inspect,
    Install,
    Update,
    Uninstall,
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

/// 仅在内置客户端目录下创建文件，既有同名 Skill 即使内容不同也不覆盖。
fn setup(
    home: PathBuf,
    target: SkillTarget,
    executable: Option<String>,
    action: SkillAction,
    crypto: &CryptoService,
) -> Result<CliSetup, AppError> {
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
    let content = include_str!("../../../skills/myterminal/SKILL.md").replace(
        "`myterminal-cli`",
        &format!("`{}`", executable.as_deref().unwrap_or("myterminal-cli")),
    );
    match action {
        SkillAction::Inspect => {}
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
    let verified = if exists {
        ownership::verify(&path, depth, crypto, &content, SkillAction::Inspect)
            .ok()
            .flatten()
    } else {
        None
    };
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
