//! SSH 隧道连接池与本地监听适配器。
//! 按连接复用有限 SSH session/channel，连接编辑或最后一条隧道关闭时统一回收池资源。

use super::*;

struct TunnelSessionLease {
    // lease 归还时需要回到原池更新 active channel 计数。
    pool: Arc<TunnelSshPool>,
    // 池内 session ID，避免 Vec 扩缩容后使用下标归还错误。
    session_id: u64,
    // ssh2::Session 是同一底层连接的句柄克隆；channel 结束后由 Drop 自动归还计数。
    session: Session,
    // 当前 lease 是否还持有该 session 的建通道权。
    opening_channel: bool,
    // 新建会话也失败时结束本轮重试，避免对离线目标反复握手。
    fresh_session: bool,
    // 共享失效标记让同一 SSH session 上的所有转发都能退出。
    failed: Arc<AtomicBool>,
}

impl TunnelSessionLease {
    // 建通道完成（包括服务端明确拒绝）后，立即允许其他请求在同一会话开通道。
    fn finish_open(&mut self) {
        if let Ok(mut state) = self.pool.inner.lock() {
            if let Some(slot) = state
                .sessions
                .iter_mut()
                .find(|slot| slot.id == self.session_id)
            {
                slot.opening_channel = false;
            }
            self.opening_channel = false;
            self.pool.available.notify_all();
        }
    }
}

impl Drop for TunnelSessionLease {
    fn drop(&mut self) {
        // 取消或超时可能留下 libssh2 的未完成请求，不能把该 session 交给其他目标。
        if self.opening_channel {
            self.failed.store(true, Ordering::Relaxed);
        }
        self.pool.release_session(self.session_id);
    }
}

impl TunnelSshPool {
    fn new(connection: ConnectionProfile) -> Self {
        Self {
            connection,
            inner: Mutex::new(TunnelSshPoolState {
                sessions: Vec::new(),
                connecting_sessions: 0,
                next_session_id: 1,
                closed: false,
            }),
            available: std::sync::Condvar::new(),
        }
    }

    fn checkout(
        self: &Arc<Self>,
        stop_flag: &AtomicBool,
        wait_for_slot: bool,
    ) -> Result<Option<TunnelSessionLease>, AppError> {
        let started_at = Instant::now();
        loop {
            if stop_flag.load(Ordering::Relaxed) {
                return Ok(None);
            }

            let mut state = self
                .inner
                .lock()
                .map_err(|_| AppError::Validation("tunnel ssh pool is unavailable".into()))?;
            if state.closed {
                return Ok(None);
            }

            if let Some(slot) = state.sessions.iter_mut().find(|slot| {
                !slot.failed.load(Ordering::Relaxed)
                    && !slot.opening_channel
                    && slot.active_channels < TUNNEL_CHANNELS_PER_SSH_SESSION
            }) {
                slot.active_channels += 1;
                slot.opening_channel = true;
                return Ok(Some(TunnelSessionLease {
                    pool: Arc::clone(self),
                    session_id: slot.id,
                    session: slot.session.clone(),
                    opening_channel: true,
                    fresh_session: false,
                    failed: Arc::clone(&slot.failed),
                }));
            }

            state
                .sessions
                .retain(|slot| !slot.failed.load(Ordering::Relaxed));
            let total_sessions = state.sessions.len() + state.connecting_sessions;
            let should_connect = state.connecting_sessions == 0
                && total_sessions < TUNNEL_MAX_SSH_SESSIONS_PER_CONNECTION;
            if should_connect {
                state.connecting_sessions += 1;
                drop(state);

                let connect_result = self.connect_session();
                let mut state = self
                    .inner
                    .lock()
                    .map_err(|_| AppError::Validation("tunnel ssh pool is unavailable".into()))?;
                state.connecting_sessions = state.connecting_sessions.saturating_sub(1);

                let session = match connect_result {
                    Ok(session) => session,
                    Err(error) => {
                        self.available.notify_all();
                        return Err(error);
                    }
                };

                if state.closed || stop_flag.load(Ordering::Relaxed) {
                    self.available.notify_all();
                    return Ok(None);
                }

                let session_id = state.next_session_id;
                state.next_session_id = state.next_session_id.saturating_add(1);
                let failed = Arc::new(AtomicBool::new(false));
                state.sessions.push(TunnelSshPoolSession {
                    id: session_id,
                    session: session.clone(),
                    active_channels: 1,
                    opening_channel: true,
                    failed: Arc::clone(&failed),
                });
                self.available.notify_all();
                return Ok(Some(TunnelSessionLease {
                    pool: Arc::clone(self),
                    session_id,
                    session,
                    opening_channel: true,
                    failed,
                    fresh_session: true,
                }));
            }

            // 池满是负载信号。探测让位给业务流量，转发请求也只在有限时间内等待。
            if !wait_for_slot || started_at.elapsed() >= SSH_IO_TIMEOUT {
                return Ok(None);
            }
            let (next_state, _) = self
                .available
                .wait_timeout(state, TUNNEL_POOL_WAIT)
                .map_err(|_| AppError::Validation("tunnel ssh pool wait failed".into()))?;
            drop(next_state);
        }
    }

    fn connect_session(&self) -> Result<Session, AppError> {
        let session = connect_ssh(&self.connection)?;
        // 隧道 channel 使用自己的非阻塞轮询泵，不能让 libssh2 阻塞读占住同一 session 的全局锁。
        session.set_blocking(false);
        session.set_timeout(0);
        Ok(session)
    }

    fn release_session(&self, session_id: u64) {
        let Ok(mut state) = self.inner.lock() else {
            return;
        };

        if let Some(slot) = state.sessions.iter_mut().find(|slot| slot.id == session_id) {
            slot.active_channels = slot.active_channels.saturating_sub(1);
        }

        state
            .sessions
            .retain(|slot| !slot.failed.load(Ordering::Relaxed));

        if !state.closed {
            let mut idle_kept = 0_usize;
            state.sessions.retain(|slot| {
                if slot.active_channels > 0 {
                    true
                } else {
                    idle_kept += 1;
                    idle_kept <= TUNNEL_MAX_IDLE_SSH_SESSIONS_PER_CONNECTION
                }
            });
        }

        self.available.notify_all();
    }

    fn close(&self) {
        if let Ok(mut state) = self.inner.lock() {
            state.closed = true;
            for slot in state.sessions.drain(..) {
                slot.failed.store(true, Ordering::Relaxed);
            }
            self.available.notify_all();
        }
    }
}

pub(in crate::commands) fn get_or_create_tunnel_ssh_pool(
    state: &AppState,
    connection: &ConnectionProfile,
) -> Result<Arc<TunnelSshPool>, AppError> {
    let mut pools = lock_tunnel_ssh_pools(state)?;
    if let Some(pool) = pools.get(&connection.id) {
        return Ok(Arc::clone(pool));
    }

    // 池按连接配置快照创建；连接编辑会关闭旧池，新隧道自然使用新配置。
    let pool = Arc::new(TunnelSshPool::new(connection.clone()));
    pools.insert(connection.id.clone(), Arc::clone(&pool));
    Ok(pool)
}

pub(in crate::commands) fn drop_tunnel_ssh_pool(state: &AppState, connection_id: &str) {
    if let Ok(mut pools) = lock_tunnel_ssh_pools(state) {
        if let Some(pool) = pools.remove(connection_id) {
            pool.close();
        }
    }
}

pub(in crate::commands) fn clear_tunnel_ssh_pools(state: &AppState) {
    if let Ok(mut pools) = lock_tunnel_ssh_pools(state) {
        for pool in pools.drain().map(|(_, pool)| pool) {
            pool.close();
        }
    }
}

pub(in crate::commands) fn cleanup_unused_tunnel_ssh_pool(
    state: &AppState,
    connection_id: &str,
) -> Result<(), AppError> {
    let has_running_tunnel = lock_tunnels(state)?
        .values()
        .any(|runtime| runtime.connection_id == connection_id);
    if !has_running_tunnel {
        drop_tunnel_ssh_pool(state, connection_id);
    }
    Ok(())
}

pub(in crate::commands) fn stop_connection_tunnel_runtimes(
    state: &AppState,
    connection_id: &str,
) -> Result<(), AppError> {
    let mut tunnel_runtime = lock_tunnels(state)?;
    let tunnel_ids = tunnel_runtime
        .iter()
        .filter_map(|(tunnel_id, runtime)| {
            (runtime.connection_id == connection_id).then(|| tunnel_id.clone())
        })
        .collect::<Vec<_>>();

    for tunnel_id in tunnel_ids {
        if let Some(runtime) = tunnel_runtime.remove(&tunnel_id) {
            runtime.stop_flag.store(true, Ordering::Relaxed);
        }
    }
    drop(tunnel_runtime);

    drop_tunnel_ssh_pool(state, connection_id);
    Ok(())
}

pub(in crate::commands) fn mark_connection_tunnels_stopped(
    state: &AppState,
    connection_id: &str,
) -> Result<(), AppError> {
    let mut tunnels = state.storage.load_tunnels()?;
    let mut changed = false;
    for tunnel in &mut tunnels {
        if tunnel.connection_id == connection_id && tunnel.has_active_status() {
            tunnel.status = "stopped".into();
            changed = true;
        }
    }

    if changed {
        state.storage.save_tunnels(&tunnels)?;
    }
    Ok(())
}

// 转发和健康检查共用此入口。失效的池连接会立即淘汰，同一个本地请求可继续尝试新连接。
fn open_pooled_channel(
    pool: &Arc<TunnelSshPool>,
    remote_host: &str,
    remote_port: u16,
    stop_flag: &AtomicBool,
    wait_for_slot: bool,
) -> Result<Option<(TunnelSessionLease, Channel)>, DirectTcpipError> {
    for _ in 0..=TUNNEL_MAX_SSH_SESSIONS_PER_CONNECTION {
        let Some(mut lease) = pool
            .checkout(stop_flag, wait_for_slot)
            .map_err(|_| DirectTcpipError::Transport)?
        else {
            return Ok(None);
        };
        if stop_flag.load(Ordering::Relaxed) {
            lease.finish_open();
            return Ok(None);
        }
        // 用户停止一条隧道时，收完已发出的建通道请求，避免取消操作破坏同一 SSH 上的其他转发。
        let result = open_direct_tcpip_channel(&lease.session, remote_host, remote_port, || {
            lease.failed.load(Ordering::Relaxed)
        });
        match result {
            Ok(Some(channel)) => {
                lease.finish_open();
                if stop_flag.load(Ordering::Relaxed) {
                    close_tunnel_channel(channel);
                    return Ok(None);
                }
                return Ok(Some((lease, channel)));
            }
            Ok(None) if stop_flag.load(Ordering::Relaxed) => return Ok(None),
            Ok(None) => {}
            Err(DirectTcpipError::Rejected) => {
                lease.finish_open();
                return Err(DirectTcpipError::Rejected);
            }
            // 本轮刚建立的会话也超时或失败时，结束尝试，留给下一次探测或访问恢复。
            Err(DirectTcpipError::Transport) if lease.fresh_session => {
                return Err(DirectTcpipError::Transport);
            }
            Err(DirectTcpipError::Transport) => {}
        }
    }
    Err(DirectTcpipError::Transport)
}

// 完成真正的 SSH direct-tcpip 建连。只建立 TCP 通道，不向远端服务发送应用数据。
pub(in crate::commands) fn probe_tunnel(
    runtime: &crate::state::TunnelRuntime,
    tunnel: &TunnelRecord,
) -> Option<bool> {
    match open_pooled_channel(
        &runtime.pool,
        &tunnel.remote_host,
        tunnel.remote_port,
        &runtime.stop_flag,
        false,
    ) {
        Ok(Some((_lease, channel))) => {
            close_tunnel_channel(channel);
            Some(true)
        }
        Ok(None) => None,
        Err(_) => Some(false),
    }
}

fn forward_single_connection(
    pool: Arc<TunnelSshPool>,
    remote_host: String,
    remote_port: u16,
    local_stream: TcpStream,
    stop_flag: Arc<AtomicBool>,
) {
    let Ok(Some((lease, channel))) =
        open_pooled_channel(&pool, &remote_host, remote_port, &stop_flag, true)
    else {
        return;
    };

    if !proxy_tcp_stream(local_stream, channel, || {
        stop_flag.load(Ordering::Relaxed) || lease.failed.load(Ordering::Relaxed)
    }) {
        lease.failed.store(true, Ordering::Relaxed);
    }
}

pub(in crate::commands) fn spawn_tunnel_listener(
    pool: Arc<TunnelSshPool>,
    tunnel: TunnelRecord,
    stop_flag: Arc<AtomicBool>,
) -> Result<(), AppError> {
    let listener = TcpListener::bind((tunnel.bind_address.as_str(), tunnel.local_port))?;
    listener.set_nonblocking(true)?;

    thread::spawn(move || {
        while !stop_flag.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((stream, _)) => {
                    let pool = Arc::clone(&pool);
                    let remote_host = tunnel.remote_host.clone();
                    let remote_port = tunnel.remote_port;
                    let stop = Arc::clone(&stop_flag);
                    thread::spawn(move || {
                        forward_single_connection(pool, remote_host, remote_port, stream, stop);
                    });
                }
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(40));
                }
                Err(_) => break,
            }
        }
        // 先释放端口再标记监听失效，后续打开 SSH 时可以识别并重建意外退出的监听。
        drop(listener);
        stop_flag.store(true, Ordering::Relaxed);
    });

    Ok(())
}
