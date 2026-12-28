use std::{
    ffi::OsStr,
    fs,
    path::{Path, PathBuf},
};

use serde::{de::DeserializeOwned, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::{
    crypto::CryptoService,
    error::AppError,
    models::{
        AgentConversation, AgentProvider, AppSettings, ConnectionProfile, EditorDocument,
        FavoriteCommand, HistoryEntry,
        LocalTerminalCommand, LocalTerminalProfile, LocalTerminalSettings, SshJumpHost,
        SshProxyConfig, StoredAgentProvider, StoredAppSettings, StoredConnectionProfile,
        StoredSshJumpHost, StoredSshProxyConfig, TunnelRecord, WebDavSettings,
    },
};

#[derive(Debug, Clone)]
pub struct StorageService {
    data_dir: PathBuf,
}

impl StorageService {
    pub fn new(data_dir: PathBuf) -> Result<Self, AppError> {
        fs::create_dir_all(&data_dir)?;
        fs::create_dir_all(data_dir.join("backups"))?;
        fs::create_dir_all(data_dir.join("editor-cache"))?;
        Ok(Self { data_dir })
    }

    pub fn default_data_dir() -> PathBuf {
        // 1) 显式环境变量优先：外部 MCP 客户端拉起 CLI 时用它精确指向数据目录，安装版也可覆盖。
        if let Ok(dir) = std::env::var("MYTERMINAL_DATA_DIR") {
            let trimmed = dir.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }

        // 2) 开发态保持项目根下的 .myterminal-data，避免打断开发机上已有连接与密钥。
        if cfg!(debug_assertions) {
            return Self::legacy_cwd_data_dir();
        }

        // 3) 安装版使用每用户可写的稳定目录（Windows: %APPDATA%\com.myterminal.app）。
        //    工作目录随快捷方式变化，且 Program Files 通常不可写，必须落到用户数据目录，
        //    这样 discovery 文件路径确定可写，MCP 配置无论从哪启动都一致。
        let stable = Self::platform_data_dir();
        // 首次运行时把旧布局（可执行文件旁 / 当前目录下的 .myterminal-data）迁移过来，保留原目录便于回滚。
        Self::migrate_legacy_data_if_needed(&stable);
        stable
    }

    /// 旧版数据目录：基于当前工作目录（src-tauri 时取父目录）下的 .myterminal-data。
    fn legacy_cwd_data_dir() -> PathBuf {
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        let base = if cwd.file_name() == Some(OsStr::new("src-tauri")) {
            cwd.parent().map(Path::to_path_buf).unwrap_or(cwd)
        } else {
            cwd
        };
        base.join(".myterminal-data")
    }

    /// 每用户可写的稳定数据目录。Windows 用 %APPDATA%，其它平台回退到 HOME 下的隐藏目录。
    fn platform_data_dir() -> PathBuf {
        // identifier 与 tauri.conf.json 的 com.myterminal.app 保持一致，和 Tauri appDataDir 同址。
        const APP_IDENTIFIER: &str = "com.myterminal.app";
        if cfg!(windows) {
            if let Ok(appdata) = std::env::var("APPDATA") {
                let trimmed = appdata.trim();
                if !trimmed.is_empty() {
                    return PathBuf::from(trimmed).join(APP_IDENTIFIER);
                }
            }
        } else if let Ok(home) = std::env::var("HOME") {
            let trimmed = home.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed)
                    .join(".local")
                    .join("share")
                    .join(APP_IDENTIFIER);
            }
        }
        // 环境变量缺失时兜底到旧布局，至少保证功能可用。
        Self::legacy_cwd_data_dir()
    }

    /// 若稳定目录尚不存在而旧目录存在，则整目录复制迁移一次；原目录保留不动，便于回滚。
    fn migrate_legacy_data_if_needed(stable: &Path) {
        // 稳定目录已初始化过（存在 master.key）就不再迁移，避免覆盖用户新数据。
        if stable.join("master.key").exists() {
            return;
        }
        // 候选旧目录：当前工作目录布局，以及可执行文件同级 / 上级目录下的 .myterminal-data。
        let mut candidates = vec![Self::legacy_cwd_data_dir()];
        if let Ok(exe) = std::env::current_exe() {
            for ancestor in exe.ancestors() {
                candidates.push(ancestor.join(".myterminal-data"));
            }
        }
        for legacy in candidates {
            if legacy == stable {
                continue;
            }
            // 以 master.key 为准判断是否为有效的旧数据目录。
            if legacy.join("master.key").exists() {
                if copy_dir_recursive(&legacy, stable).is_ok() {
                    return;
                }
            }
        }
    }

    pub fn data_dir_path(&self) -> &Path {
        &self.data_dir
    }

    pub fn key_path(&self) -> PathBuf {
        self.data_dir.join("master.key")
    }

    pub fn settings_file_path(&self) -> PathBuf {
        self.settings_path()
    }

    pub fn connections_file_path(&self) -> PathBuf {
        self.connections_path()
    }

    pub fn history_file_path(&self) -> PathBuf {
        self.history_path()
    }

    pub fn tunnels_file_path(&self) -> PathBuf {
        self.tunnels_path()
    }

    pub fn agent_providers_file_path(&self) -> PathBuf {
        self.agent_providers_path()
    }

    pub fn local_terminals_file_path(&self) -> PathBuf {
        self.local_terminals_path()
    }

    pub fn favorite_commands_file_path(&self) -> PathBuf {
        self.favorite_commands_path()
    }

    pub fn agent_bridge_secret_path(&self) -> PathBuf {
        self.data_dir.join("agent-bridge-secret.json")
    }

    pub fn agent_bridge_discovery_path(&self) -> PathBuf {
        self.data_dir.join("agent-bridge-discovery.json")
    }

    /// 所有 MyTerminal 构建共用的 Broker 注册目录；安装版与开发版使用不同数据目录，
    /// 但 MCP 仍可从这里发现同一台机器上后启动且健康的 GUI Broker。
    pub fn agent_bridge_registry_dir_path() -> PathBuf {
        Self::platform_data_dir().join("agent-bridge-instances")
    }

    /// MCP stdio 入口必须脱离安装目录与 Cargo target：GUI 或 dev 重启时，Codex 已拉起的 CLI 进程仍需存活。
    /// 安装版与开发版共用该目录，但具体文件按内容指纹分版，避免互相覆盖正在运行的 Windows 可执行文件。
    pub fn agent_bridge_mcp_runtime_dir_path() -> PathBuf {
        Self::platform_data_dir().join("mcp-runtime")
    }

    pub fn downloads_dir_path(&self) -> PathBuf {
        self.data_dir.join("downloads")
    }

    /// 字体资源包是可重新下载的大体积本地资源：发布版放入 LOCALAPPDATA，避免随漫游配置同步；
    /// 开发版继续放在工作区数据目录，防止调试构建误用或修改已安装应用的字体缓存。
    pub fn font_packs_dir_path(&self) -> PathBuf {
        if !cfg!(debug_assertions) && cfg!(windows) {
            if let Ok(local_appdata) = std::env::var("LOCALAPPDATA") {
                let trimmed = local_appdata.trim();
                if !trimmed.is_empty() {
                    return PathBuf::from(trimmed)
                        .join("com.myterminal.app")
                        .join("font-packs");
                }
            }
        }
        self.data_dir.join("font-packs")
    }

    pub fn exports_dir_path(&self) -> PathBuf {
        self.data_dir.join("exports")
    }

    fn settings_path(&self) -> PathBuf {
        self.data_dir.join("settings.json")
    }

    fn connections_path(&self) -> PathBuf {
        self.data_dir.join("connections.json")
    }

    fn history_path(&self) -> PathBuf {
        self.data_dir.join("history.json")
    }

    fn tunnels_path(&self) -> PathBuf {
        self.data_dir.join("tunnels.json")
    }

    fn local_terminals_path(&self) -> PathBuf {
        self.data_dir.join("local-terminals.json")
    }

    fn favorite_commands_path(&self) -> PathBuf {
        self.data_dir.join("favorite-commands.json")
    }

    /// AI 端点单独存文件，确保 API Key 在本机始终以密文落盘；
    /// WebDAV 与本地导出由配置包构建流程显式读取解密后的端点，行为与 SSH 连接凭据一致。
    fn agent_providers_path(&self) -> PathBuf {
        self.data_dir.join("agent-providers.json")
    }

    /// AI 对话历史；与端点配置分开存，便于用户单独清理聊天记录。
    fn agent_conversations_path(&self) -> PathBuf {
        self.data_dir.join("agent-conversations.json")
    }

    fn editor_cache_dir(&self) -> PathBuf {
        self.data_dir.join("editor-cache")
    }

    fn backup_dir(&self) -> PathBuf {
        self.data_dir.join("backups")
    }

    fn read_json_or_default<T>(&self, path: &Path) -> Result<T, AppError>
    where
        T: DeserializeOwned + Default,
    {
        if !path.exists() {
            return Ok(T::default());
        }

        let raw = fs::read_to_string(path)?;
        if raw.trim().is_empty() {
            return Ok(T::default());
        }

        Ok(serde_json::from_str(&raw)?)
    }

    fn write_json<T>(&self, path: &Path, value: &T) -> Result<(), AppError>
    where
        T: Serialize,
    {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(path, serde_json::to_string_pretty(value)?)?;
        Ok(())
    }

    pub fn backup_existing_file(&self, source: &Path, label: &str) -> Result<(), AppError> {
        if !source.exists() {
            return Ok(());
        }

        let timestamp = chrono::Utc::now().format("%Y%m%d-%H%M%S").to_string();
        let destination = self.backup_dir().join(format!("{label}-{timestamp}.json"));
        fs::copy(source, destination)?;
        Ok(())
    }

    /// 启动时一次性把旧配置的右键行为切换为菜单，保留其他原始设置。
    pub fn migrate_terminal_right_click_behavior(&self) -> Result<(), AppError> {
        let path = self.settings_path();
        let Some(mut stored) = self.read_json_or_default::<Option<Map<String, Value>>>(&path)?
        else {
            return Ok(());
        };
        if stored.get("terminal_right_click_menu_migrated") == Some(&Value::Bool(true)) {
            return Ok(());
        }

        stored.insert("terminal_right_click_behavior".into(), "menu".into());
        stored.insert("terminal_right_click_menu_migrated".into(), true.into());
        // 偏好与标记一起替换，失败时保留旧文件供下次启动重试。
        let temporary = self
            .data_dir
            .join(format!("settings-{}.tmp", uuid::Uuid::new_v4()));
        let result = self.write_json(&temporary, &stored).and_then(|()| {
            fs::rename(&temporary, &path)?;
            Ok(())
        });
        if result.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        result
    }

    pub fn load_settings(&self, crypto: &CryptoService) -> Result<AppSettings, AppError> {
        let stored =
            self.read_json_or_default::<Option<StoredAppSettings>>(&self.settings_path())?;
        let Some(stored) = stored else {
            return Ok(AppSettings::default());
        };

        Ok(AppSettings {
            ui_language: stored.ui_language,
            theme_mode: stored.theme_mode,
            update_channel: stored.update_channel,
            runtime_resource_refresh_interval_sec: stored.runtime_resource_refresh_interval_sec,
            runtime_resource_source: stored.runtime_resource_source,
            ssh_keepalive_interval_sec: stored.ssh_keepalive_interval_sec,
            shell_latin_font_family: if stored.shell_latin_font_family == "JetBrains Mono Light" {
                "JetBrains Mono".to_string()
            } else {
                stored.shell_latin_font_family
            },
            shell_cjk_font_family: stored.shell_cjk_font_family,
            shell_font_family: if stored.shell_font_family == "JetBrains Mono Light" {
                "JetBrains Mono".to_string()
            } else {
                stored.shell_font_family
            },
            shell_font_size: stored.shell_font_size,
            shell_line_height: stored.shell_line_height,
            agent_chat_latin_font_family: stored.agent_chat_latin_font_family,
            agent_chat_cjk_font_family: stored.agent_chat_cjk_font_family,
            agent_chat_font_size: stored.agent_chat_font_size,
            agent_chat_line_height: stored.agent_chat_line_height,
            agent_chat_auto_compact: stored.agent_chat_auto_compact,
            agent_chat_compact_threshold: stored.agent_chat_compact_threshold,
            agent_chat_paste_block_threshold: stored.agent_chat_paste_block_threshold,
            ui_latin_font_family: stored.ui_latin_font_family,
            ui_cjk_font_family: stored.ui_cjk_font_family,
            ui_font_size: stored.ui_font_size,
            terminal_background: stored.terminal_background,
            terminal_foreground: stored.terminal_foreground,
            accent_color: stored.accent_color,
            background_image: stored.background_image,
            terminal_background_image_opacity: stored.terminal_background_image_opacity,
            terminal_background_image_fit: stored.terminal_background_image_fit,
            terminal_right_click_behavior: stored.terminal_right_click_behavior,
            terminal_line_wrap_mode: stored.terminal_line_wrap_mode,
            terminal_match_selection: stored.terminal_match_selection,
            terminal_command_input_highlight: stored.terminal_command_input_highlight,
            terminal_command_input_color: stored.terminal_command_input_color,
            terminal_command_input_bold: stored.terminal_command_input_bold,
            terminal_gutter_show_line_number: stored.terminal_gutter_show_line_number,
            terminal_gutter_show_timestamp: stored.terminal_gutter_show_timestamp,
            compact_sidebar: stored.compact_sidebar,
            show_command_ghost: stored.show_command_ghost,
            local_terminal_notification_enabled: stored.local_terminal_notification_enabled,
            local_terminal_notification_only_when_background: stored
                .local_terminal_notification_only_when_background,
            connection_groups: stored.connection_groups,
            connection_order: stored.connection_order,
            quick_commands: stored.quick_commands,
            // MCP Bridge 开关和自动执行策略都是用户明确保存的本机配置，重启后按原值恢复；
            // 新安装仍使用 AgentBridgeSettings::default() 的关闭状态，不会未经授权自动暴露 Broker。
            agent_bridge: stored.agent_bridge,
            webdav: WebDavSettings {
                base_url: stored.webdav_base_url,
                username: stored.webdav_username,
                password: crypto.decrypt_local(&stored.webdav_password_encrypted)?,
                sync_passphrase: String::new(),
                remote_path: if stored.webdav_remote_path.is_empty()
                    && !stored.webdav_remote_settings_path.is_empty()
                {
                    stored.webdav_remote_settings_path
                } else {
                    stored.webdav_remote_path
                },
                auto_sync_enabled: stored.webdav_auto_sync_enabled,
                auto_sync_interval_minutes: crate::models::normalize_webdav_auto_sync_interval_minutes(
                    stored.webdav_auto_sync_interval_minutes,
                ),
                max_backups: crate::models::normalize_webdav_max_backups(stored.webdav_max_backups),
                remote_settings_path: String::new(),
                remote_connections_path: String::new(),
            },
        })
    }

    pub fn save_settings(
        &self,
        settings: &AppSettings,
        crypto: &CryptoService,
    ) -> Result<(), AppError> {
        let stored = StoredAppSettings {
            ui_language: settings.ui_language.clone(),
            theme_mode: settings.theme_mode.clone(),
            update_channel: settings.update_channel,
            runtime_resource_refresh_interval_sec: settings.runtime_resource_refresh_interval_sec,
            runtime_resource_source: settings.runtime_resource_source.clone(),
            ssh_keepalive_interval_sec: settings.ssh_keepalive_interval_sec,
            shell_latin_font_family: settings.shell_latin_font_family.clone(),
            shell_cjk_font_family: settings.shell_cjk_font_family.clone(),
            shell_font_family: settings.shell_font_family.clone(),
            shell_font_size: settings.shell_font_size,
            shell_line_height: settings.shell_line_height,
            agent_chat_latin_font_family: settings.agent_chat_latin_font_family.clone(),
            agent_chat_cjk_font_family: settings.agent_chat_cjk_font_family.clone(),
            agent_chat_font_size: settings.agent_chat_font_size,
            agent_chat_line_height: settings.agent_chat_line_height,
            agent_chat_auto_compact: settings.agent_chat_auto_compact,
            agent_chat_compact_threshold: settings.agent_chat_compact_threshold,
            agent_chat_paste_block_threshold: settings.agent_chat_paste_block_threshold,
            ui_latin_font_family: settings.ui_latin_font_family.clone(),
            ui_cjk_font_family: settings.ui_cjk_font_family.clone(),
            ui_font_size: settings.ui_font_size,
            terminal_background: settings.terminal_background.clone(),
            terminal_foreground: settings.terminal_foreground.clone(),
            accent_color: settings.accent_color.clone(),
            background_image: settings.background_image.clone(),
            terminal_background_image_opacity: settings.terminal_background_image_opacity,
            terminal_background_image_fit: settings.terminal_background_image_fit.clone(),
            terminal_right_click_behavior: settings.terminal_right_click_behavior.clone(),
            terminal_right_click_menu_migrated: true,
            terminal_line_wrap_mode: settings.terminal_line_wrap_mode.clone(),
            terminal_match_selection: settings.terminal_match_selection,
            terminal_command_input_highlight: settings.terminal_command_input_highlight,
            terminal_command_input_color: settings.terminal_command_input_color.clone(),
            terminal_command_input_bold: settings.terminal_command_input_bold,
            terminal_gutter_show_line_number: settings.terminal_gutter_show_line_number,
            terminal_gutter_show_timestamp: settings.terminal_gutter_show_timestamp,
            compact_sidebar: settings.compact_sidebar,
            show_command_ghost: settings.show_command_ghost,
            local_terminal_notification_enabled: settings.local_terminal_notification_enabled,
            local_terminal_notification_only_when_background: settings
                .local_terminal_notification_only_when_background,
            connection_groups: settings.connection_groups.clone(),
            connection_order: settings.connection_order.clone(),
            quick_commands: settings.quick_commands.clone(),
            agent_bridge: settings.agent_bridge.clone(),
            webdav_base_url: settings.webdav.base_url.clone(),
            webdav_username: settings.webdav.username.clone(),
            webdav_password_encrypted: crypto.encrypt_local(&settings.webdav.password)?,
            webdav_remote_path: settings.webdav.remote_path.clone(),
            webdav_auto_sync_enabled: settings.webdav.auto_sync_enabled,
            webdav_auto_sync_interval_minutes:
                crate::models::normalize_webdav_auto_sync_interval_minutes(
                    settings.webdav.auto_sync_interval_minutes,
                ),
            webdav_max_backups: crate::models::normalize_webdav_max_backups(
                settings.webdav.max_backups,
            ),
            webdav_remote_settings_path: String::new(),
            webdav_remote_connections_path: String::new(),
        };
        self.write_json(&self.settings_path(), &stored)
    }

    pub fn load_connections(
        &self,
        crypto: &CryptoService,
    ) -> Result<Vec<ConnectionProfile>, AppError> {
        let stored =
            self.read_json_or_default::<Vec<StoredConnectionProfile>>(&self.connections_path())?;
        stored
            .into_iter()
            .map(|item| {
                let private_key_text = crypto.decrypt_local(&item.private_key_text_encrypted)?;
                let passphrase = crypto.decrypt_local(&item.passphrase_encrypted)?;
                let jump_hosts = item
                    .jump_hosts
                    .into_iter()
                    .map(|jump_host| {
                        let private_key_text =
                            crypto.decrypt_local(&jump_host.private_key_text_encrypted)?;
                        let passphrase = crypto.decrypt_local(&jump_host.passphrase_encrypted)?;
                        Ok(SshJumpHost {
                            id: jump_host.id,
                            name: jump_host.name,
                            host: jump_host.host,
                            port: jump_host.port,
                            username: jump_host.username,
                            auth_method: jump_host.auth_method,
                            password: crypto.decrypt_local(&jump_host.password_encrypted)?,
                            private_key_path: jump_host.private_key_path,
                            private_key_text: (!private_key_text.is_empty()).then_some(private_key_text),
                            passphrase: (!passphrase.is_empty()).then_some(passphrase),
                        })
                    })
                    .collect::<Result<Vec<_>, AppError>>()?;
                let proxy_password = crypto.decrypt_local(&item.proxy.password_encrypted)?;
                Ok(ConnectionProfile {
                    id: item.id,
                    protocol: item.protocol,
                    name: item.name,
                    group_path: item.group_path,
                    host: item.host,
                    port: item.port,
                    username: item.username,
                    auth_method: item.auth_method,
                    password: crypto.decrypt_local(&item.password_encrypted)?,
                    private_key_path: item.private_key_path,
                    private_key_text: (!private_key_text.is_empty()).then_some(private_key_text),
                    passphrase: (!passphrase.is_empty()).then_some(passphrase),
                    jump_hosts,
                    proxy: SshProxyConfig {
                        enabled: item.proxy.enabled,
                        proxy_type: item.proxy.proxy_type,
                        host: item.proxy.host,
                        port: item.proxy.port,
                        username: item.proxy.username,
                        password: (!proxy_password.is_empty()).then_some(proxy_password),
                    },
                    note: item.note,
                })
            })
            .collect()
    }

    pub fn save_connections(
        &self,
        connections: &[ConnectionProfile],
        crypto: &CryptoService,
    ) -> Result<(), AppError> {
        let stored: Result<Vec<_>, AppError> = connections
            .iter()
            .map(|item| {
                let jump_hosts: Result<Vec<_>, AppError> = item
                    .jump_hosts
                    .iter()
                    .map(|jump_host| {
                        Ok(StoredSshJumpHost {
                            id: jump_host.id.clone(),
                            name: jump_host.name.clone(),
                            host: jump_host.host.clone(),
                            port: jump_host.port,
                            username: jump_host.username.clone(),
                            auth_method: jump_host.auth_method.clone(),
                            password_encrypted: crypto.encrypt_local(&jump_host.password)?,
                            private_key_path: jump_host.private_key_path.clone(),
                            private_key_text_encrypted: crypto
                                .encrypt_local(jump_host.private_key_text.as_deref().unwrap_or(""))?,
                            passphrase_encrypted: crypto
                                .encrypt_local(jump_host.passphrase.as_deref().unwrap_or(""))?,
                        })
                    })
                    .collect();
                Ok(StoredConnectionProfile {
                    id: item.id.clone(),
                    protocol: item.protocol.clone(),
                    name: item.name.clone(),
                    group_path: item.group_path.clone(),
                    host: item.host.clone(),
                    port: item.port,
                    username: item.username.clone(),
                    auth_method: item.auth_method.clone(),
                    password_encrypted: crypto.encrypt_local(&item.password)?,
                    private_key_path: item.private_key_path.clone(),
                    private_key_text_encrypted: crypto
                        .encrypt_local(item.private_key_text.as_deref().unwrap_or(""))?,
                    passphrase_encrypted: crypto
                        .encrypt_local(item.passphrase.as_deref().unwrap_or(""))?,
                    jump_hosts: jump_hosts?,
                    proxy: StoredSshProxyConfig {
                        enabled: item.proxy.enabled,
                        proxy_type: item.proxy.proxy_type.clone(),
                        host: item.proxy.host.clone(),
                        port: item.proxy.port,
                        username: item.proxy.username.clone(),
                        password_encrypted: crypto.encrypt_local(item.proxy.password.as_deref().unwrap_or(""))?,
                    },
                    note: item.note.clone(),
                })
            })
            .collect();
        // 整批加密完成后再写同目录临时文件，避免磁盘写满或进程中断截断已有连接。
        let bytes = serde_json::to_vec_pretty(&stored?)?;
        let mut temp = tempfile::NamedTempFile::new_in(&self.data_dir)?;
        std::io::Write::write_all(temp.as_file_mut(), &bytes)?;
        temp.as_file().sync_all()?;
        temp.persist(self.connections_path()).map_err(|e| e.error)?;
        Ok(())
    }

    /// 读取全部 AI 端点，API Key 解密后仅供后端调用使用。
    pub fn load_agent_providers(
        &self,
        crypto: &CryptoService,
    ) -> Result<Vec<AgentProvider>, AppError> {
        let stored =
            self.read_json_or_default::<Vec<StoredAgentProvider>>(&self.agent_providers_path())?;
        stored
            .into_iter()
            .map(|item| {
                let api_key = crypto.decrypt_local(&item.api_key_encrypted)?;
                Ok(AgentProvider {
                    id: item.id,
                    name: item.name,
                    protocol: item.protocol,
                    base_url: item.base_url,
                    auth_style: item.auth_style,
                    has_api_key: !api_key.is_empty(),
                    api_key,
                    models: item.models,
                })
            })
            .collect()
    }

    pub fn save_agent_providers(
        &self,
        providers: &[AgentProvider],
        crypto: &CryptoService,
    ) -> Result<(), AppError> {
        let stored: Result<Vec<_>, AppError> = providers
            .iter()
            .map(|item| {
                Ok(StoredAgentProvider {
                    id: item.id.clone(),
                    name: item.name.clone(),
                    protocol: item.protocol.clone(),
                    base_url: item.base_url.clone(),
                    auth_style: item.auth_style.clone(),
                    api_key_encrypted: crypto.encrypt_local(&item.api_key)?,
                    models: item.models.clone(),
                })
            })
            .collect();
        self.write_json(&self.agent_providers_path(), &stored?)
    }

    /// 读取全部 AI 对话，按更新时间倒序。
    pub fn load_agent_conversations(&self) -> Result<Vec<AgentConversation>, AppError> {
        let mut list =
            self.read_json_or_default::<Vec<AgentConversation>>(&self.agent_conversations_path())?;
        list.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        Ok(list)
    }

    /// 覆盖保存对话列表；只保留最近若干条，避免文件无限增长。
    pub fn save_agent_conversations(
        &self,
        conversations: &[AgentConversation],
    ) -> Result<(), AppError> {
        const MAX_CONVERSATIONS: usize = 100;
        let mut list = conversations.to_vec();
        list.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        list.truncate(MAX_CONVERSATIONS);
        self.write_json(&self.agent_conversations_path(), &list)
    }

    pub fn load_history(&self) -> Result<Vec<HistoryEntry>, AppError> {
        self.read_json_or_default(&self.history_path())
    }

    pub fn save_history(&self, history: &[HistoryEntry]) -> Result<(), AppError> {
        self.write_json(&self.history_path(), &history)
    }

    pub fn load_tunnels(&self) -> Result<Vec<TunnelRecord>, AppError> {
        self.read_json_or_default(&self.tunnels_path())
    }

    pub fn save_tunnels(&self, tunnels: &[TunnelRecord]) -> Result<(), AppError> {
        self.write_json(&self.tunnels_path(), &tunnels)
    }

    pub fn load_local_terminals(&self) -> Result<LocalTerminalSettings, AppError> {
        let stored = self.read_json_or_default::<LocalTerminalSettings>(&self.local_terminals_path())?;
        // 兼容旧版本留下的失效历史，读取时修正并落盘，避免重启后仍保留已删除命令。
        let stale_history = stored.profiles.iter().any(|profile| {
            stored.resolve_startup_command(&profile.command) != profile.command.trim()
        });
        let normalized = normalize_local_terminal_settings(stored);
        if stale_history {
            self.write_json(&self.local_terminals_path(), &normalized)?;
        }
        Ok(normalized)
    }

    pub fn save_local_terminals(&self, settings: &LocalTerminalSettings) -> Result<(), AppError> {
        let normalized = normalize_local_terminal_settings(settings.clone());
        self.write_json(&self.local_terminals_path(), &normalized)
    }

    /// 加载收藏命令列表；若文件不存在则返回空列表
    pub fn load_favorite_commands(&self) -> Result<Vec<FavoriteCommand>, AppError> {
        self.read_json_or_default(&self.favorite_commands_path())
    }

    /// 持久化保存收藏命令列表
    pub fn save_favorite_commands(&self, items: &[FavoriteCommand]) -> Result<(), AppError> {
        self.write_json(&self.favorite_commands_path(), &items)
    }

    fn editor_cache_path(&self, connection_id: &str, remote_path: &str) -> PathBuf {
        let digest = Sha256::digest(format!("{connection_id}:{remote_path}").as_bytes());
        let hex = digest
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        self.editor_cache_dir().join(format!("{hex}.json"))
    }

    pub fn load_editor_cache(
        &self,
        connection_id: &str,
        remote_path: &str,
    ) -> Result<Option<EditorDocument>, AppError> {
        let path = self.editor_cache_path(connection_id, remote_path);
        if !path.exists() {
            return Ok(None);
        }
        Ok(Some(self.read_json_or_default::<EditorDocument>(&path)?))
    }

    pub fn save_editor_cache(&self, document: &EditorDocument) -> Result<(), AppError> {
        let path = self.editor_cache_path(&document.connection_id, &document.path);
        self.write_json(&path, document)
    }
}

/// 递归复制目录内容，用于把旧数据目录整体迁移到新的稳定目录。
/// 目标已存在的同名文件不覆盖，保证迁移幂等且不会破坏用户在新目录里的改动。
fn copy_dir_recursive(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let target = to.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&entry.path(), &target)?;
        } else if !target.exists() {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// 清洗命令与历史配置，再依据当前可选列表修正失效的历史命令及标题，保留目录和使用时间。
fn normalize_local_terminal_settings(settings: LocalTerminalSettings) -> LocalTerminalSettings {
    let mut command_ids = std::collections::HashSet::new();
    let mut commands = Vec::<LocalTerminalCommand>::new();

    // 内置命令只强制补齐“本地终端”（id == "shell"），其余内置项如被用户删除则不予补回。
    let default_cmds = vec![
        LocalTerminalCommand {
            id: "shell".into(),
            name: "本地终端".into(),
            command: String::new(),
            icon: None,
            built_in: true,
        }
    ];
    for command in settings.commands.into_iter().chain(default_cmds) {
        let name = command.name.trim();
        let command_text = command.command.trim();
        if name.is_empty() || (!command.built_in && command_text.is_empty()) {
            continue;
        }
        let id = if command.id.trim().is_empty() {
            if command_text.is_empty() {
                "shell".into()
            } else {
                command_text.to_string()
            }
        } else {
            command.id.trim().to_string()
        };
        if command_ids.insert(id.clone()) {
            commands.push(LocalTerminalCommand {
                id,
                name: name.to_string(),
                command: command_text.to_string(),
                icon: command.icon,
                built_in: command.built_in,
            });
        }
    }

    let mut profile_ids = std::collections::HashSet::new();
    let profiles = settings
        .profiles
        .into_iter()
        .filter_map(|profile| {
            let cwd = profile.cwd.trim();
            let command = profile.command.trim();
            if cwd.is_empty() {
                return None;
            }
            let id = if profile.id.trim().is_empty() {
                uuid::Uuid::new_v4().to_string()
            } else {
                profile.id.trim().to_string()
            };
            if !profile_ids.insert(id.clone()) {
                return None;
            }
            let title = profile.title.trim();
            Some(LocalTerminalProfile {
                id,
                title: if title.is_empty() {
                    if command.is_empty() {
                        cwd.to_string()
                    } else {
                        format!("{command} · {cwd}")
                    }
                } else {
                    title.to_string()
                },
                cwd: cwd.to_string(),
                command: command.to_string(),
                last_used_at: profile.last_used_at,
            })
        })
        .collect();

    let mut normalized = LocalTerminalSettings {
        shell_path: settings.shell_path.trim().to_string(),
        // 默认系统终端只保存 id 引用，路径失效或开关关闭时由启动阶段判定并回落，不做写入期清洗。
        default_shell_id: settings.default_shell_id.trim().to_string(),
        shells: settings.shells,
        commands,
        profiles,
    };
    // 历史标题与内部命令同步回退，防止旧工具名称继续影响重新打开后的会话展示。
    for index in 0..normalized.profiles.len() {
        let command = normalized.resolve_startup_command(&normalized.profiles[index].command);
        let profile = &mut normalized.profiles[index];
        if profile.command != command {
            profile.command = command;
            profile.title = if profile.command.is_empty() {
                profile.cwd.clone()
            } else {
                format!("{} · {}", profile.command, profile.cwd)
            };
        }
    }
    normalized
}

#[cfg(test)]
mod app_settings_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn new_settings_default_to_menu_without_creating_a_settings_file() {
        let directory =
            std::env::temp_dir().join(format!("myterminal-settings-{}", uuid::Uuid::new_v4()));
        let storage = StorageService::new(directory.clone()).unwrap();
        let crypto = CryptoService::new(storage.key_path()).unwrap();

        storage.migrate_terminal_right_click_behavior().unwrap();
        let settings = storage.load_settings(&crypto).unwrap();
        assert_eq!(settings.terminal_right_click_behavior, "menu");
        assert!(!storage.settings_file_path().exists());

        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn legacy_right_click_behavior_migrates_only_once() {
        let directory =
            std::env::temp_dir().join(format!("myterminal-settings-{}", uuid::Uuid::new_v4()));
        let storage = StorageService::new(directory.clone()).unwrap();
        let crypto = CryptoService::new(storage.key_path()).unwrap();
        let path = storage.settings_file_path();
        // 使用尚未包含迁移标记的旧文件，验证迁移保留先前版本的原始字段。
        let mut legacy = json!({
            "theme_mode": "dark",
            "terminal_right_click_behavior": "paste",
            "webdav_remote_settings_path": "/custom"
        });
        storage.write_json(&path, &legacy).unwrap();

        storage.migrate_terminal_right_click_behavior().unwrap();
        legacy["terminal_right_click_behavior"] = json!("menu");
        legacy["terminal_right_click_menu_migrated"] = json!(true);
        assert_eq!(storage.read_json_or_default::<Value>(&path).unwrap(), legacy);
        let mut settings = storage.load_settings(&crypto).unwrap();
        assert_eq!(settings.terminal_right_click_behavior, "menu");

        // 用户手动切回粘贴后，重新打开同一数据目录也要保留该选择。
        settings.terminal_right_click_behavior = "paste".into();
        storage.save_settings(&settings, &crypto).unwrap();
        let restarted = StorageService::new(directory.clone()).unwrap();
        restarted.migrate_terminal_right_click_behavior().unwrap();
        assert_eq!(
            restarted
                .load_settings(&crypto)
                .unwrap()
                .terminal_right_click_behavior,
            "paste"
        );

        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn webdav_auto_sync_settings_default_persist_and_normalize() {
        let directory =
            std::env::temp_dir().join(format!("myterminal-webdav-sync-{}", uuid::Uuid::new_v4()));
        let storage = StorageService::new(directory.clone()).unwrap();
        let crypto = CryptoService::new(storage.key_path()).unwrap();

        // 模拟缺少定时同步字段的旧设置文件，加载时应填充默认值（关闭、60 分钟、保留 10 份）。
        let legacy = json!({
            "webdav_base_url": "https://dav.example.com",
            "webdav_remote_path": "/myterminal"
        });
        storage.write_json(&storage.settings_file_path(), &legacy).unwrap();

        let mut settings = storage.load_settings(&crypto).unwrap();
        assert!(!settings.webdav.auto_sync_enabled);
        assert_eq!(settings.webdav.auto_sync_interval_minutes, 60);
        assert_eq!(settings.webdav.max_backups, 10);

        // 保存越界值时应归一化到合法区间，正常值原样持久化。
        settings.webdav.auto_sync_enabled = true;
        settings.webdav.auto_sync_interval_minutes = 0;
        settings.webdav.max_backups = 5000;
        storage.save_settings(&settings, &crypto).unwrap();

        let reloaded = storage.load_settings(&crypto).unwrap();
        assert!(reloaded.webdav.auto_sync_enabled);
        assert_eq!(reloaded.webdav.auto_sync_interval_minutes, 60);
        assert_eq!(reloaded.webdav.max_backups, 1000);

        fs::remove_dir_all(directory).unwrap();
    }
}

#[cfg(test)]
mod local_terminal_history_tests {
    use super::*;

    /// 构造已删除 pi 预设、但历史仍保留 pi 的旧配置；默认终端刻意设为第二项。
    fn stale_settings() -> LocalTerminalSettings {
        serde_json::from_value(serde_json::json!({
            "defaultShellId": "cmd",
            "shells": [
                { "id": "hidden", "name": "Hidden", "command": "hidden.exe", "enabled": false },
                { "id": "invalid", "name": "Invalid", "command": " ", "enabled": true },
                { "id": "pwsh", "name": "PowerShell 7", "command": "pwsh.exe", "enabled": true },
                { "id": "cmd", "name": "CMD", "command": "cmd.exe", "enabled": true }
            ],
            "commands": [
                { "id": "shell", "name": "本地终端", "command": "", "builtIn": true },
                { "id": "codex", "name": "Codex", "command": "codex" }
            ],
            "profiles": [{
                "id": "history", "title": "pi · C:/work", "cwd": "C:/work",
                "command": "pi", "lastUsedAt": "2026-10-20"
            }]
        })).unwrap()
    }

    #[test]
    fn removed_preset_falls_back_to_first_enabled_shell_and_updates_title() {
        let normalized = normalize_local_terminal_settings(stale_settings());
        let profile = &normalized.profiles[0];
        assert_eq!(profile.command, "shell:pwsh");
        assert_eq!(profile.title, "shell:pwsh · C:/work");
        assert_eq!(profile.id, "history");
        assert_eq!(profile.cwd, "C:/work");
        assert_eq!(profile.last_used_at, "2026-10-20");
    }

    #[test]
    fn disabled_shells_fall_back_to_first_preset() {
        let mut settings = stale_settings();
        for shell in &mut settings.shells {
            shell.enabled = false;
        }
        let normalized = normalize_local_terminal_settings(settings);
        assert_eq!(normalized.profiles[0].command, "codex");
        assert_eq!(normalized.profiles[0].title, "codex · C:/work");
    }

    #[test]
    fn empty_options_clear_stale_command() {
        let mut settings = stale_settings();
        settings.shells.clear();
        settings.commands.clear();
        let normalized = normalize_local_terminal_settings(settings);
        assert_eq!(normalized.profiles[0].command, "");
        assert_eq!(normalized.profiles[0].title, "C:/work");
    }

    #[test]
    fn valid_commands_and_custom_titles_are_preserved() {
        let mut settings = stale_settings();
        settings.profiles[0].command = "codex".into();
        settings.profiles[0].title = "自定义标题".into();
        assert_eq!(settings.resolve_startup_command("shell:cmd"), "shell:cmd");
        assert_eq!(settings.resolve_startup_command("shell:removed"), "shell:pwsh");
        let normalized = normalize_local_terminal_settings(settings);
        assert_eq!(normalized.profiles[0].command, "codex");
        assert_eq!(normalized.profiles[0].title, "自定义标题");
    }

    #[test]
    fn loading_old_history_and_saving_settings_persist_fallback() {
        // 仅使用本次测试独占的临时目录，覆盖旧文件升级与删除后的保存，不触碰用户配置。
        let directory = std::env::temp_dir().join(format!("myterminal-history-{}", uuid::Uuid::new_v4()));
        let storage = StorageService::new(directory.clone()).unwrap();
        let path = storage.local_terminals_file_path();
        fs::write(&path, serde_json::to_vec(&stale_settings()).unwrap()).unwrap();
        let loaded = storage.load_local_terminals().unwrap();
        assert_eq!(loaded.profiles[0].command, "shell:pwsh");
        let persisted: LocalTerminalSettings = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(persisted.profiles[0].command, "shell:pwsh");
        assert_eq!(persisted.profiles[0].title, "shell:pwsh · C:/work");

        let mut settings = stale_settings();
        settings.shells.clear();
        storage.save_local_terminals(&settings).unwrap();
        let persisted: LocalTerminalSettings = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(persisted.profiles[0].command, "codex");
        assert_eq!(storage.load_local_terminals().unwrap().profiles[0].command, "codex");
        fs::remove_dir_all(directory).unwrap();
    }
}

#[cfg(test)]
mod settings_upgrade_tests {
    use super::*;

    #[test]
    fn old_settings_file_keeps_user_values_and_defaults_only_new_fields() {
        // 仅使用本次测试独占的临时目录：模拟升级前保存的设置文件（缺少命令输入相关字段），
        // 读取后用户原有设置必须原样保留，只有新增字段取默认值。
        let directory = std::env::temp_dir().join(format!("myterminal-settings-{}", uuid::Uuid::new_v4()));
        let storage = StorageService::new(directory.clone()).unwrap();
        let crypto = CryptoService::new(directory.join("master.key")).unwrap();

        let mut custom = AppSettings::default();
        custom.theme_mode = "dark".into();
        custom.shell_font_size = 19;
        custom.terminal_background = "#101820".into();
        custom.terminal_match_selection = false;
        custom.terminal_gutter_show_timestamp = false;
        storage.save_settings(&custom, &crypto).unwrap();

        // 删掉本次新增的字段，得到“旧版本”设置文件。
        let path = storage.settings_file_path();
        let mut raw: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let object = raw.as_object_mut().unwrap();
        for key in [
            "terminal_command_input_highlight",
            "terminal_command_input_color",
            "terminal_command_input_bold",
        ] {
            assert!(object.remove(key).is_some(), "新增字段应以 {key} 写入设置文件");
        }
        fs::write(&path, serde_json::to_vec(&raw).unwrap()).unwrap();

        let loaded = storage.load_settings(&crypto).unwrap();
        assert_eq!(loaded.theme_mode, "dark");
        assert_eq!(loaded.shell_font_size, 19);
        assert_eq!(loaded.terminal_background, "#101820");
        assert!(!loaded.terminal_match_selection);
        assert!(!loaded.terminal_gutter_show_timestamp);
        assert!(loaded.terminal_command_input_highlight);
        assert_eq!(loaded.terminal_command_input_color, "#2f37a8");
        assert!(loaded.terminal_command_input_bold);

        // 修改新字段后保存再读取，确保新字段本身也能持久化。
        let mut changed = loaded;
        changed.terminal_command_input_color = "#0f766e".into();
        changed.terminal_command_input_bold = false;
        storage.save_settings(&changed, &crypto).unwrap();
        let reloaded = storage.load_settings(&crypto).unwrap();
        assert_eq!(reloaded.terminal_command_input_color, "#0f766e");
        assert!(!reloaded.terminal_command_input_bold);
        assert_eq!(reloaded.shell_font_size, 19);
        fs::remove_dir_all(directory).unwrap();
    }
}
