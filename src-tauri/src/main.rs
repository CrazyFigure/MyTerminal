// 发布版使用 Windows GUI 子系统，避免安装后额外弹出 myterminal.exe 控制台窗口。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::atomic::Ordering;

use myterminal::{agent_bridge, commands, state::AppState};
use tauri::{Manager, WindowEvent};
#[cfg(windows)]
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Settings3, COREWEBVIEW2_PROCESS_FAILED_KIND,
    COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
};
#[cfg(windows)]
use webview2_com::ProcessFailedEventHandler;
#[cfg(windows)]
use windows_core::Interface;

// 单实例插件在第二个进程启动时聚焦已有主窗口，避免重复实例。
fn focus_existing_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        // 先还原并显示已有窗口，再切到前台。
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

const WEBVIEW2_BROWSER_ARGS_ENV: &str = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";

// 固定使用软件渲染：终端界面以文字和少量合成为主，CPU 光栅化足够流畅，
// 且实测 WebView2 内存大头在 renderer 进程，GPU 模式并不省内存，反而要承担显卡驱动重置导致的黑屏等兼容问题。
// 开发态与发布态保持一致，避免调试时看到的渲染效果与用户不同；仅保留 --hardware-acceleration 供排障对照。
fn should_use_software_rendering() -> bool {
    !std::env::args().any(|arg| arg == "--hardware-acceleration")
}

// 追加 --disable-gpu 到 WebView2 浏览器参数；返回修改前的环境变量，供 WebView 创建后还原。
fn apply_software_rendering_webview_args() -> Option<Option<String>> {
    // WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 由 WebView2 加载器识别并追加到浏览器进程参数，
    // 与 Wry 自身默认参数（--disable-features=...）叠加而非覆盖，因此不必重复声明默认项。
    const DISABLE_GPU: &str = "--disable-gpu";
    let original = std::env::var(WEBVIEW2_BROWSER_ARGS_ENV).ok();
    let mut args = original.clone().unwrap_or_default();
    // 只匹配完整参数，不能把 --disable-gpu-compositing 等其它开关误判成已经关闭 GPU。
    if args.split_ascii_whitespace().any(|arg| arg == DISABLE_GPU) {
        return None;
    }
    if !args.is_empty() {
        args.push(' ');
    }
    args.push_str(DISABLE_GPU);
    std::env::set_var(WEBVIEW2_BROWSER_ARGS_ENV, args);
    Some(original)
}

// WebView2 浏览器进程已带参启动后还原环境变量，
// 否则本地终端、RDP 等子进程会继承 --disable-gpu，连带把用户从终端里启动的其它 WebView2 应用也切成软件渲染。
fn restore_webview_browser_args_env(original: Option<String>) {
    match original {
        Some(value) => std::env::set_var(WEBVIEW2_BROWSER_ARGS_ENV, value),
        None => std::env::remove_var(WEBVIEW2_BROWSER_ARGS_ENV),
    }
}

// Windows WebView2 默认把 F5、Ctrl+R、打印、缩放、页面查找和开发者工具等按键当作浏览器功能；
// 桌面终端不需要这些浏览器行为，统一关闭后，Monaco 与 xterm 仍可按各自键位处理编辑和终端输入。
#[cfg(windows)]
fn disable_webview_browser_accelerators(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    window.with_webview(|webview| {
        // 兼容极旧 WebView2：接口或设置项不可用时由前端 keydown 继续兜底最危险的刷新快捷键。
        let disable_result = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|core| core.Settings())
                .and_then(|settings| settings.cast::<ICoreWebView2Settings3>())
                .and_then(|settings| settings.SetAreBrowserAcceleratorKeysEnabled(false))
        };
        if let Err(error) = disable_result {
            eprintln!("failed to disable WebView2 browser accelerator keys: {error}");
        }
    })
}

// 长时间闲置、息屏或睡眠唤醒后，部分显卡驱动（AMD 居多）会重置图形设备，WebView2 GPU 进程随之退出；
// Chromium 会拉起新 GPU 进程，但窗口合成画面可能停留在黑屏，需要在窗口重新获得焦点时补刷一次。
#[cfg(windows)]
static WEBVIEW_REPAINT_PENDING: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

// 监听 WebView2 子进程异常：GPU 进程退出时强制重绘，渲染进程崩溃时页面已不可用则重载。
#[cfg(windows)]
fn watch_webview_process_failures(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    // 回调内持有窗口句柄而非 COM 控制器，避免 CoreWebView2 ↔ 控制器循环引用。
    let handle = window.clone();
    window.with_webview(move |webview| {
        let register_result = unsafe {
            webview.controller().CoreWebView2().and_then(|core| {
                let handler = ProcessFailedEventHandler::create(Box::new(move |sender, args| {
                    let Some(args) = args else { return Ok(()) };
                    let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                    args.ProcessFailedKind(&mut kind)?;
                    if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED {
                        // 新 GPU 进程可能尚未就绪，此刻重绘未必生效；标记后在切回窗口时再补一次。
                        WEBVIEW_REPAINT_PENDING.store(true, Ordering::SeqCst);
                        repaint_webview(&handle);
                    } else if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
                        // 渲染进程退出后页面已失效，重载由前端 bootstrap 重新拉取后端状态。
                        if let Some(core) = sender {
                            let _ = core.Reload();
                        }
                    } else {
                        eprintln!("WebView2 process failed: kind={}", kind.0);
                    }
                    Ok(())
                }));
                let mut token = 0i64;
                core.add_ProcessFailed(&handler, &mut token)
            })
        };
        if let Err(error) = register_result {
            eprintln!("failed to watch WebView2 process failures: {error}");
        }
    })
}

// 切换控制器可见性，让 WebView2 丢弃旧合成层并向新 GPU 进程重新提交画面。
#[cfg(windows)]
fn repaint_webview(window: &tauri::WebviewWindow) {
    let _ = window.with_webview(|webview| unsafe {
        let controller = webview.controller();
        let mut visible = windows_core::BOOL::default();
        // 当前不可见的 WebView 在窗口重新获得焦点后补刷。
        if controller.IsVisible(&mut visible).is_err() || !visible.as_bool() {
            return;
        }
        let _ = controller.SetIsVisible(false);
        let _ = controller.SetIsVisible(true);
        let _ = controller.NotifyParentWindowPositionChanged();
    });
}

fn main() {
    let app_state = AppState::new().expect("failed to initialize app state");

    // 渲染模式必须在 WebView2 创建前决定；记录原始环境变量，待主窗口 WebView 创建后还原。
    let webview_args_env_to_restore = if should_use_software_rendering() {
        apply_software_rendering_webview_args()
    } else {
        None
    };

    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.manage(commands::updates::installer::UpdateInstallerState::default());
    builder
        // single-instance 必须第一个注册：第二个进程启动时其回调触发并聚焦已有窗口，随后新进程自行退出。
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            focus_existing_main_window(app);
        }))
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .manage(app_state)
        .setup(move |app| {
            #[cfg(windows)]
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || commands::updates::installer::cleanup_applied_installers(&handle));
            }
            // 配置中的主窗口在 setup 前已同步创建 WebView2 环境，浏览器参数已生效，此时还原不影响渲染模式。
            if let Some(original) = webview_args_env_to_restore {
                restore_webview_browser_args_env(original);
            }
            #[cfg(debug_assertions)]
            if let Some(window) = app.get_webview_window("main") {
                // 安装版与开发版可同时运行后，任务栏和窗口切换器必须明确标出开发实例，避免审批时认错窗口。
                let _ = window.set_title("MyTerminal Dev");
                // 浏览器加速键（F12/Ctrl+Shift+I）已统一关闭，开发版需要排查性能时用环境变量直接打开开发者工具。
                if std::env::var_os("MYTERMINAL_DEVTOOLS").is_some_and(|value| value == "1") {
                    window.open_devtools();
                }
            }
            #[cfg(windows)]
            if let Some(window) = app.get_webview_window("main") {
                // 必须在原生 WebView 创建后立即关闭浏览器加速键，覆盖左/右/底栏、设置页和所有弹窗。
                disable_webview_browser_accelerators(&window)?;
                // 进程异常监听失败不影响启动，仅失去黑屏自愈能力。
                if let Err(error) = watch_webview_process_failures(&window) {
                    eprintln!("failed to access WebView2 for process watch: {error}");
                }
            }
            // Broker 属于后端常驻能力，必须在 Tauri setup 阶段按持久化设置启动，
            // 不能依赖 WebView 完成前端 bootstrap；窗口隐藏、页面加载失败时 MCP 仍应可用。
            {
                let state = app.state::<AppState>();
                // 在允许前端读取设置前完成一次性迁移；此时单实例插件已接管重复启动。
                state.storage.migrate_terminal_right_click_behavior()?;
                agent_bridge::set_app_handle(&state.agent_bridge, app.handle().clone())?;
                let settings = state.storage.load_settings(&state.crypto)?;
                agent_bridge::ensure_server(
                    &state.agent_bridge,
                    &state.storage,
                    &state.crypto,
                    &settings.agent_bridge,
                )?;
            }
            commands::cli::refresh_on_startup(app.handle());
            // 开发态在终端按 Ctrl+C 时，Windows 只终止 npm/cargo 进程链而不通知 GUI 进程，
            // 导致 WebView 检测到 dev server 断连而弹出崩溃框。这里捕获信号并触发正常窗口关闭，
            // 复用 CloseRequested 的后端清理路径，让开发态退出与点击关闭按钮表现一致。
            {
                let ctrlc_handle = app.handle().clone();
                // 忽略重复注册错误：热重载或多次 setup 时不应因已存在处理器而 panic 中断启动。
                let _ = ctrlc::set_handler(move || {
                    // 窗口操作需回到主线程执行；先隐藏窗口再关闭，避免 dev server 被同时杀掉时
                    // WebView2 检测到页面断连并弹出崩溃上报框。
                    let handle = ctrlc_handle.clone();
                    let inner = handle.clone();
                    let _ = handle.run_on_main_thread(move || {
                        if let Some(window) = inner.get_webview_window("main") {
                            let _ = window.hide();
                            let _ = window.close();
                        } else {
                            inner.exit(0);
                        }
                    });
                });
            }
            // 启动后台 SSH 保活守护线程，防止辅助会话与隧道池会话在应用后台运行时空闲掉线。
            commands::spawn_keepalive_daemon(app.handle().clone());
            // 启动隧道健康监控线程，定时验证转发目标并把状态变化通知前端。
            commands::spawn_tunnel_monitor(app.handle().clone());
            // 启动 WebDAV 定时同步守护线程，按配置间隔自动备份并保留最近份数。
            commands::spawn_webdav_auto_sync_daemon(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            // 后台期间 GPU 进程退出过时，切回窗口补一次强制重绘，避免黑屏。
            #[cfg(windows)]
            if let WindowEvent::Focused(true) = event {
                if WEBVIEW_REPAINT_PENDING.swap(false, Ordering::SeqCst) {
                    if let Some(window) = window.app_handle().get_webview_window(window.label()) {
                        repaint_webview(&window);
                    }
                }
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app_handle = window.app_handle().clone();
                let state = app_handle.state::<AppState>();
                if state.is_shutting_down.swap(true, Ordering::SeqCst) {
                    return;
                }

                // 关闭窗口时先让界面消失，再后台清理 SSH/MCP 后端，避免远端 close 阻塞用户退出体验。
                // 清理完成后触发一次真实 close，让 WebView/Chromium 在开发模式下按正常窗口销毁路径退出。
                api.prevent_close();
                let _ = window.hide();
                let cleanup_window = window.clone();
                std::thread::spawn(move || {
                    let state = app_handle.state::<AppState>();
                    let _ = commands::shutdown_app_backends(&state);
                    if cleanup_window.close().is_err() {
                        app_handle.exit(0);
                    }
                });
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::bootstrap_state,
            commands::save_app_settings,
            commands::load_local_terminal_settings,
            commands::save_local_terminal_settings,
            commands::load_favorite_commands,
            commands::save_favorite_commands,
            commands::detect_system_shells,
            commands::list_system_fonts,
            commands::clipboard::read_clipboard_attachment,
            commands::font_pack::get_font_pack_status,
            commands::font_pack::download_font_pack,
            commands::font_pack::import_font_pack,
            commands::font_pack::remove_font_pack,
            commands::cli::cli_setup,
            commands::cli::cc_switch::skill_status,
            commands::cli::mcp::mcp_setup,
            commands::agent::agent_bridge_status,
            commands::agent::list_agent_bridge_requests,
            commands::agent::approve_agent_bridge_request,
            commands::agent::reject_agent_bridge_request,
            commands::agent::clear_agent_bridge_requests,
            commands::agent::show_agent_bridge_notification,
            commands::notifications::show_local_terminal_notification,
            commands::notifications::clear_local_terminal_notification,
            commands::agent::reset_agent_bridge_token,
            commands::agent::set_agent_bridge_enabled,
            commands::agent::list_agent_providers,
            commands::agent::save_agent_providers,
            commands::agent::start_agent_chat,
            commands::agent::cancel_agent_chat,
            commands::agent::read_agent_attachment,
            commands::agent::list_agent_conversations,
            commands::agent::save_agent_conversation,
            commands::agent::delete_agent_conversation,
            commands::connections::test_connection,
            commands::connections::create_connection,
            commands::connections::update_connection,
            commands::connections::delete_connection,
            commands::open_ssh_session,
            commands::connections::open_rdp_connection,
            commands::open_local_terminal_session,
            commands::close_ssh_session,
            commands::write_terminal_input,
            commands::read_terminal_output,
            commands::resize_terminal,
            commands::remote_files::list_remote_files,
            commands::remote_files::upload_remote_file,
            commands::remote_files::upload_local_paths,
            commands::remote_files::find_remote_upload_conflicts,
            commands::remote_files::cancel_sftp_transfer,
            commands::remote_files::download_remote_file,
            commands::remote_files::download_remote_paths,
            commands::remote_drag::start_remote_file_drag,
            commands::remote_files::create_remote_entry,
            commands::remote_files::delete_remote_path,
            commands::remote_files::delete_remote_paths,
            commands::remote_files::copy_remote_paths,
            commands::remote_files::rename_remote_path,
            commands::remote_files::load_editor_document,
            commands::remote_files::save_editor_document,
            commands::list_tunnels,
            commands::runtime_monitor::start_runtime_overview_monitor,
            commands::runtime_monitor::set_runtime_overview_monitor_paused,
            commands::runtime_monitor::refresh_runtime_overview_monitor,
            commands::runtime_monitor::stop_runtime_overview_monitor,
            commands::runtime_monitor::get_runtime_resource_usage,
            commands::runtime_monitor::get_runtime_connection_list,
            commands::runtime_monitor::release_runtime_detail_session,
            commands::open_tunnel,
            commands::update_tunnel,
            commands::start_tunnel,
            commands::close_tunnel,
            commands::delete_tunnel,
            commands::read_remote_shell_history,
            commands::append_command_history,
            commands::get_command_suggestions,
            commands::updates::check_for_updates,
            commands::updates::fetch_remote_background_image,
            #[cfg(windows)]
            commands::updates::installer::prepare_windows_update,
            #[cfg(windows)]
            commands::updates::installer::apply_windows_update,
            commands::updates::open_external_url,
            commands::config_sync::export_local_config,
            commands::config_sync::import_local_config,
            commands::config_sync::test_webdav_connection,
            commands::config_sync::upload_settings_to_webdav,
            commands::config_sync::list_settings_backups,
            commands::config_sync::download_settings_from_webdav,
            commands::config_sync::upload_connections_to_webdav,
            commands::config_sync::list_connections_backups,
            commands::config_sync::download_connections_from_webdav,
            commands::config_sync::upload_config_to_webdav,
            commands::config_sync::list_config_backups,
            commands::config_sync::download_config_from_webdav,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
