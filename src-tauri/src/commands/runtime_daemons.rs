use std::sync::Mutex;

use chrono::{DateTime, Duration as ChronoDuration, Utc};

use crate::{
    models::{normalize_webdav_auto_sync_interval_minutes, WebDavSettings},
    state::RuntimeOverviewMonitorControl,
};

use super::tunnel_lifecycle::{is_current_tunnel_runtime, recover_tunnel_listener};
use super::*;

#[derive(Debug, Clone, PartialEq, Eq)]
struct WebDavScheduleKey {
    enabled: bool,
    interval_minutes: u32,
    base_url: String,
    username: String,
    password: String,
    remote_path: String,
}

impl WebDavScheduleKey {
    fn from_settings(webdav: &WebDavSettings) -> Self {
        Self {
            enabled: webdav.auto_sync_enabled && !webdav.base_url.trim().is_empty(),
            interval_minutes: normalize_webdav_auto_sync_interval_minutes(
                webdav.auto_sync_interval_minutes,
            ),
            base_url: webdav.base_url.trim().to_string(),
            username: webdav.username.clone(),
            password: webdav.password.clone(),
            remote_path: webdav.remote_path.trim().to_string(),
        }
    }
}

/// WebDAV 定时同步周期调度状态机：只有开关变化、周期变化、端点变化或手动上传后才重置倒计时，
/// 修改无关设置（如字体、保留份数）时保留当前已累计的等待进度。
#[derive(Debug, Default)]
struct WebDavAutoSyncScheduler {
    last_key: Option<WebDavScheduleKey>,
    last_manual_sync_revision: u64,
    next_sync_at: Option<DateTime<Utc>>,
}

impl WebDavAutoSyncScheduler {
    fn update(
        &mut self,
        webdav: &WebDavSettings,
        manual_sync_revision: u64,
        now: DateTime<Utc>,
    ) -> Option<DateTime<Utc>> {
        let key = WebDavScheduleKey::from_settings(webdav);
        if !key.enabled {
            self.last_key = Some(key);
            self.last_manual_sync_revision = manual_sync_revision;
            self.next_sync_at = None;
            return None;
        }

        let should_reset = self.next_sync_at.is_none()
            || self.last_key.as_ref() != Some(&key)
            || self.last_manual_sync_revision != manual_sync_revision;
        if should_reset {
            self.next_sync_at =
                Some(now + ChronoDuration::minutes(i64::from(key.interval_minutes)));
        }

        self.last_key = Some(key);
        self.last_manual_sync_revision = manual_sync_revision;
        self.next_sync_at
    }

    fn schedule_next(&mut self, interval_minutes: u32, now: DateTime<Utc>) {
        let normalized = normalize_webdav_auto_sync_interval_minutes(interval_minutes);
        self.next_sync_at = Some(now + ChronoDuration::minutes(i64::from(normalized)));
    }
}

pub(super) fn stop_all_runtimes(state: &AppState) -> Result<(), AppError> {
    let mut sessions = lock_sessions(state)?;
    for runtime in sessions.drain().map(|(_, runtime)| runtime) {
        runtime.stop_flag.store(true, Ordering::Relaxed);
        let _ = runtime.control_tx.send(SessionControl::Close);
    }
    drop(sessions);
    clear_auxiliary_sessions(state);
    clear_runtime_detail_sessions(state);

    if let Ok(mut monitors) = state.runtime_overview_monitors.lock() {
        for (_, runtime) in monitors.drain() {
            let _ = runtime.control_tx.send(RuntimeOverviewMonitorControl::Stop);
        }
    }

    let _operation = lock_tunnel_operations(state)?;
    let mut tunnels = lock_tunnels(state)?;
    for runtime in tunnels.drain().map(|(_, runtime)| runtime) {
        runtime.stop_flag.store(true, Ordering::Relaxed);
    }
    drop(tunnels);
    lock_manually_stopped_tunnels(state)?.clear();
    clear_tunnel_ssh_pools(state);
    Ok(())
}

/// 后台 SSH 保活守护线程：周期性向辅助会话与隧道池会话发送协议级 keepalive，
/// 避免它们在应用后台运行时被服务端/NAT 因空闲回收。交互终端在自己的 shell 循环里保活，此处不处理。
/// 只有进程未被系统挂起时才生效；Windows 后台节流挂起整个进程时无线程可运行，属于系统层限制。
pub fn spawn_keepalive_daemon(app_handle: tauri::AppHandle) {
    thread::spawn(move || loop {
        // 每轮读取最新保活间隔（0=关闭）；用 clamp 出一个不小于最小周期的睡眠时长。
        let interval_sec = {
            let state = app_handle.state::<AppState>();
            if state.is_shutting_down.load(Ordering::Relaxed) {
                return;
            }
            state.ssh_keepalive_interval_sec.load(Ordering::Relaxed)
        };

        let sleep_for = if interval_sec == 0 {
            KEEPALIVE_DAEMON_MIN_TICK
        } else {
            Duration::from_secs(interval_sec).max(KEEPALIVE_DAEMON_MIN_TICK)
        };
        thread::sleep(sleep_for);

        let state = app_handle.state::<AppState>();
        if state.is_shutting_down.load(Ordering::Relaxed) {
            return;
        }
        // 无论保活是否开启，每轮都顺带回收空闲超时或超量的辅助连接与监控明细连接，收敛长时间运行的常驻内存。
        evict_idle_auxiliary_sessions(&state);
        evict_idle_runtime_detail_sessions(&state);
        // 间隔为 0 表示用户关闭了保活，本轮不再发 keepalive，仅保持线程存活等待重新开启。
        if state.ssh_keepalive_interval_sec.load(Ordering::Relaxed) == 0 {
            continue;
        }

        // 辅助会话：先克隆出 Arc 列表再逐个 try_lock，避免长时间占用注册表锁；
        // 会话正被文件/状态操作持有时直接跳过，keepalive 可等下一轮。
        let auxiliary = {
            match state.auxiliary_sessions.lock() {
                Ok(map) => map.values().cloned().collect::<Vec<_>>(),
                Err(_) => Vec::new(),
            }
        };
        for session in auxiliary {
            if let Ok(guard) = session.try_lock() {
                let _ = guard.session.keepalive_send();
            }
        }

        // 监控明细会话保活
        let detail_sessions = {
            match state.runtime_detail_sessions.lock() {
                Ok(map) => map.values().cloned().collect::<Vec<_>>(),
                Err(_) => Vec::new(),
            }
        };
        for session in detail_sessions {
            if let Ok(guard) = session.try_lock() {
                let _ = guard.session.keepalive_send();
            }
        }

        // 隧道池会话：在池锁内克隆 Session 句柄（ssh2::Session 是同一底层连接的句柄克隆），
        // 释放池锁后再发 keepalive，避免持池锁做网络调用阻塞 checkout/release。
        let pool_sessions = {
            let mut collected: Vec<Session> = Vec::new();
            if let Ok(pools) = state.tunnel_ssh_pools.lock() {
                for pool in pools.values() {
                    if let Ok(inner) = pool.inner.lock() {
                        for slot in &inner.sessions {
                            if !slot.failed.load(Ordering::Relaxed) {
                                collected.push(slot.session.clone());
                            }
                        }
                    }
                }
            }
            collected
        };
        for session in pool_sessions {
            let _ = session.keepalive_send();
        }
    });
}

/// 后台按隧道检查 SSH 转发和远端 TCP 目标。网络操作在工作线程内完成，不占用配置操作锁。
pub fn spawn_tunnel_monitor(app_handle: tauri::AppHandle) {
    thread::spawn(move || loop {
        thread::sleep(TUNNEL_MONITOR_TICK);
        let state = app_handle.state::<AppState>();
        if state.is_shutting_down.load(Ordering::Relaxed) {
            return;
        }
        monitor_tunnel_health(&app_handle, &state);
    });
}

fn monitor_tunnel_health(app_handle: &tauri::AppHandle, state: &AppState) {
    let jobs = (|| -> Result<_, AppError> {
        let _operation = lock_tunnel_operations(state)?;
        let runtimes = lock_tunnels(state)?;
        if runtimes.is_empty() {
            return Ok(Vec::new());
        }
        Ok(state
            .storage
            .load_tunnels()?
            .into_iter()
            .filter_map(|tunnel| {
                let runtime = runtimes.get(&tunnel.id)?.clone();
                Some((tunnel, runtime))
            })
            .collect::<Vec<_>>())
    })();
    let Ok(jobs) = jobs else {
        return;
    };

    // 每轮限定探测并发；慢主机等待期间，其他工作线程可以继续处理不同隧道。
    let worker_count = jobs.len().min(TUNNEL_MONITOR_CONCURRENCY);
    let pending = Mutex::new(jobs.into_iter());
    thread::scope(|scope| {
        for _ in 0..worker_count {
            scope.spawn(|| loop {
                if state.is_shutting_down.load(Ordering::Relaxed) {
                    return;
                }
                let job = pending.lock().ok().and_then(|mut pending| pending.next());
                let Some((tunnel, runtime)) = job else {
                    return;
                };
                if runtime.stop_flag.load(Ordering::Relaxed) {
                    // 只有同一次启动的监听可以恢复，避免覆盖下一次启动或复活用户已停止的隧道。
                    if recover_tunnel_listener(state, &tunnel.id, &runtime, |record| {
                        let _ = app_handle.emit("tunnel-status-changed", record);
                    })
                    .is_err()
                    {
                        update_tunnel_health(
                            app_handle,
                            state,
                            &tunnel.id,
                            &runtime,
                            "unreachable",
                        );
                    }
                    continue;
                }
                if let Some(healthy) = ssh_transport::probe_tunnel(&runtime, &tunnel) {
                    let status = if healthy { "running" } else { "unreachable" };
                    update_tunnel_health(app_handle, state, &tunnel.id, &runtime, status);
                }
            });
        }
    });
}

// 只把当前监听的状态变化落盘并通知界面，旧监听的迟到结果直接丢弃。
fn update_tunnel_health(
    app_handle: &tauri::AppHandle,
    state: &AppState,
    tunnel_id: &str,
    runtime: &TunnelRuntime,
    status: &str,
) {
    let Ok(_operation) = lock_tunnel_operations(state) else {
        return;
    };
    if state.is_shutting_down.load(Ordering::Relaxed)
        || !matches!(
            is_current_tunnel_runtime(state, tunnel_id, runtime),
            Ok(true)
        )
        || (status == "running" && runtime.stop_flag.load(Ordering::Relaxed))
    {
        return;
    }
    let Ok(mut tunnels) = state.storage.load_tunnels() else {
        return;
    };
    let Some(tunnel) = tunnels.iter_mut().find(|tunnel| tunnel.id == tunnel_id) else {
        return;
    };
    if tunnel.status == status {
        return;
    }
    tunnel.status = status.into();
    let changed = tunnel.clone();
    if state.storage.save_tunnels(&tunnels).is_ok() {
        let _ = app_handle.emit("tunnel-status-changed", changed);
    }
}

/// 后台 WebDAV 定时同步守护线程：按设定间隔自动上传配置包并清理超出保留份数的更早备份；
/// 未开启定时同步或未配置地址时零 CPU 休眠，保存设置或应用退出时立即唤醒重评估。
pub fn spawn_webdav_auto_sync_daemon(app_handle: tauri::AppHandle) {
    const MAX_WAIT_CHUNK: Duration = Duration::from_secs(30);

    thread::spawn(move || {
        let mut scheduler = WebDavAutoSyncScheduler::default();

        loop {
            let state = app_handle.state::<AppState>();
            if state.is_shutting_down.load(Ordering::Relaxed) {
                return;
            }

            let (revision, manual_sync_revision) = {
                let (lock, _) = &*state.webdav_auto_sync_notify;
                match lock.lock() {
                    Ok(guard) => (guard.revision, guard.manual_sync_revision),
                    Err(_) => (0, 0),
                }
            };

            let Ok(settings) = state.storage.load_settings(&state.crypto) else {
                let (lock, cvar) = &*state.webdav_auto_sync_notify;
                if let Ok(guard) = lock.lock() {
                    if guard.revision == revision && !state.is_shutting_down.load(Ordering::Relaxed)
                    {
                        let _ = cvar.wait_timeout(guard, MAX_WAIT_CHUNK);
                    }
                }
                continue;
            };

            let next_sync_at =
                scheduler.update(&settings.webdav, manual_sync_revision, Utc::now());

            match next_sync_at {
                None => {
                    let (lock, cvar) = &*state.webdav_auto_sync_notify;
                    if let Ok(mut guard) = lock.lock() {
                        while guard.revision == revision
                            && !state.is_shutting_down.load(Ordering::Relaxed)
                        {
                            let Ok(next_guard) = cvar.wait(guard) else {
                                return;
                            };
                            guard = next_guard;
                        }
                    }
                }
                Some(target_time) => {
                    let now = Utc::now();
                    if now < target_time {
                        let remaining = (target_time - now).to_std().unwrap_or(Duration::ZERO);
                        let wait_for = remaining.min(MAX_WAIT_CHUNK);
                        let (lock, cvar) = &*state.webdav_auto_sync_notify;
                        if let Ok(guard) = lock.lock() {
                            if guard.revision == revision
                                && !state.is_shutting_down.load(Ordering::Relaxed)
                            {
                                let _ = cvar.wait_timeout(guard, wait_for);
                            }
                        }
                        continue;
                    }

                    // 到点后执行一次同步；完成后基于当前最新间隔安排下一次，不补跑积压任务。
                    tauri::async_runtime::block_on(
                        super::config_sync::run_scheduled_webdav_sync(&app_handle, &state),
                    );
                    if state.is_shutting_down.load(Ordering::Relaxed) {
                        return;
                    }
                    let interval = state
                        .storage
                        .load_settings(&state.crypto)
                        .map(|latest| latest.webdav.auto_sync_interval_minutes)
                        .unwrap_or(settings.webdav.auto_sync_interval_minutes);
                    scheduler.schedule_next(interval, Utc::now());
                }
            }
        }
    });
}

pub fn shutdown_app_backends(state: &AppState) -> Result<(), AppError> {
    // 退出只清理 MyTerminal 自己的 SSH、隧道与 Broker；stdio MCP 属于 Codex 等客户端进程，必须跨 GUI 重启保留。
    // 唤醒定时同步守护线程，确保其尽快检查到 is_shutting_down 并退出。
    super::config_sync::notify_webdav_auto_sync_config_changed(state);
    let mut first_error: Option<AppError> = None;
    if let Err(error) = stop_all_runtimes(state) {
        first_error = Some(error);
    }
    if let Err(error) = agent_bridge::stop_server(&state.agent_bridge, &state.storage) {
        if first_error.is_none() {
            first_error = Some(error);
        }
    }
    if let Some(error) = first_error {
        Err(error)
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod webdav_auto_sync_scheduler_tests {
    use super::WebDavAutoSyncScheduler;
    use crate::models::WebDavSettings;
    use chrono::{Duration, TimeZone, Utc};

    fn sample_webdav(enabled: bool, interval_minutes: u32) -> WebDavSettings {
        WebDavSettings {
            base_url: "https://dav.example.com".into(),
            username: "user".into(),
            password: "secret".into(),
            sync_passphrase: String::new(),
            remote_path: "/myterminal".into(),
            auto_sync_enabled: enabled,
            auto_sync_interval_minutes: interval_minutes,
            max_backups: 10,
            remote_settings_path: String::new(),
            remote_connections_path: String::new(),
        }
    }

    #[test]
    fn preserves_schedule_on_unrelated_updates_and_resets_on_interval_or_manual_sync() {
        let t0 = Utc.with_ymd_and_hms(2026, 12, 1, 10, 0, 0).unwrap();
        let mut scheduler = WebDavAutoSyncScheduler::default();

        // 关闭状态下不调度。
        assert!(scheduler.update(&sample_webdav(false, 60), 0, t0).is_none());

        // 打开后按 60 分钟调度。
        let first_due = scheduler.update(&sample_webdav(true, 60), 0, t0).unwrap();
        assert_eq!(first_due, t0 + Duration::minutes(60));

        // 仅修改保留份数等无关参数时，不重置当前倒计时。
        let t1 = t0 + Duration::minutes(20);
        let mut modified_keep = sample_webdav(true, 60);
        modified_keep.max_backups = 5;
        assert_eq!(scheduler.update(&modified_keep, 0, t1), Some(first_due));

        // 修改同步间隔后立即按新间隔重置周期。
        let t2 = t0 + Duration::minutes(25);
        let updated_due = scheduler.update(&sample_webdav(true, 15), 0, t2).unwrap();
        assert_eq!(updated_due, t2 + Duration::minutes(15));

        // 收到手动全量上传后重置周期。
        let t3 = t2 + Duration::minutes(5);
        let after_manual = scheduler.update(&sample_webdav(true, 15), 1, t3).unwrap();
        assert_eq!(after_manual, t3 + Duration::minutes(15));

        // 关闭后清空调度。
        assert!(scheduler.update(&sample_webdav(false, 15), 1, t3).is_none());
    }
}
