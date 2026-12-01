use std::sync::Mutex;

use crate::state::RuntimeOverviewMonitorControl;

use super::tunnel_lifecycle::{is_current_tunnel_runtime, recover_tunnel_listener};
use super::*;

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

pub fn shutdown_app_backends(state: &AppState) -> Result<(), AppError> {
    // 退出只清理 MyTerminal 自己的 SSH、隧道与 Broker；stdio MCP 属于 Codex 等客户端进程，必须跨 GUI 重启保留。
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
