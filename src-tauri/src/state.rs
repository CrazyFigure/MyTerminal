use std::{
    collections::{HashMap, VecDeque},
    sync::{
        atomic::{AtomicBool, AtomicU64},
        mpsc::Sender,
        Arc, Condvar, Mutex,
    },
    time::{Duration, Instant},
};

use crate::{
    agent_bridge::AgentBridgeRuntime,
    agent_chat::AgentChatRuntime,
    crypto::CryptoService,
    error::AppError,
    models::{ConnectionProfile, TerminalOutputChunk, TerminalSession},
    storage::StorageService,
    webdav::WebDavService,
};
use ssh2::{Session, Sftp};

#[derive(Debug, Clone)]
pub enum SessionControl {
    /// 用户按键输入；会更新“用户正在输入”的活跃度与当前行状态。
    Input(String),
    /// agent 注入的命令；与用户输入走同一条通道保证顺序，但不计入用户活跃度，
    /// 否则 agent 自己写入的命令会被误判成用户在敲字，导致下一条命令白等一个静默窗口。
    AgentInput(String),
    /// 仅在本地提示符上方显示文件活动，禁止写入远端 PTY。
    AgentActivity(String),
    Resize { cols: u16, rows: u16 },
    Close,
    /// 武装/取消 agent 命令捕获：true 表示下一个命令开始标记起进入捕获，false 表示放弃当前捕获。
    /// 必须经由控制通道下发，保证与输入写入在 shell 线程内严格有序。
    SetAgentCapture(bool),
}

/// agent 可见执行对某个终端 PTY 的占用阶段。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum AgentPtyPhase {
    /// 无 agent 占用，可被抢占。
    #[default]
    Idle,
    /// 已抢占并写入命令，等待 shell 回传命令开始标记。
    AwaitingBegin,
    /// 已收到开始标记，正在捕获输出。
    Running,
}

/// 一次 agent 可见执行的结果槽位；由 shell 线程填充，命令层通过 Condvar 取走。
#[derive(Debug, Default)]
pub struct AgentPtyRun {
    /// 命令执行结束时的退出码；超时中止时为 None。
    pub exit_code: Option<i32>,
    /// 捕获到的命令输出（已剔除 OSC 协议内容）。
    pub captured: String,
    /// 输出是否因超出捕获上限被截断。
    pub truncated: bool,
    /// 命令是否已结束（正常结束或被中止）。
    pub finished: bool,
}

/// 终端 PTY 的 agent 占用状态；随 RuntimeSession 一同创建与销毁，无需额外清理路径。
#[derive(Debug, Default)]
pub struct AgentPtyState {
    pub phase: AgentPtyPhase,
    /// shell 是否已上报具备命令边界能力（PS0/preexec 安装成功）。
    pub command_boundary_ready: bool,
    /// 远端是否处于 alternate screen（vim/top 等全屏 TUI），此时严禁注入。
    pub alternate_screen_active: bool,
    /// 最近一次提示符出现的时刻；用于判断 shell 是否空闲在提示符上。
    pub last_prompt_at: Option<Instant>,
    /// shell 当前是否停在提示符上等待输入。
    /// 提示符标记置位、命令开始标记复位——用户跑 `tail -f`、`top` 这类长命令时为 false，
    /// 此时注入会被前台程序当作输入吃掉，必须等它结束或直接回退隐藏通道。
    pub at_prompt: bool,
    /// 最近一次用户按键写入 PTY 的时刻；用于避开用户正在输入的时段。
    pub last_user_input_at: Option<Instant>,
    /// 用户当前行是否有未提交内容；有则不注入，避免与用户输入拼接。
    pub user_line_dirty: bool,
    /// 当前物理输入行末尾连续反斜杠数量；奇数个后面的 Enter 属于 Shell 续行，不能误判为行已提交。
    pub user_line_trailing_backslashes: usize,
    /// 当前运行中的 agent 命令结果槽位。
    pub active: Option<AgentPtyRun>,
}

/// 每会话未读输出的字节上限；前端通常会立即拉取并 drain，但 renderer 挂起、IPC 中断或后台会话
/// 高速输出时队列会累积，必须有硬上限，不能依赖“前端及时读取”保证内存安全。
const OUTPUT_QUEUE_MAX_BYTES: usize = 1024 * 1024;
/// 队列清空后若容量超过该阈值则收缩，避免一次突发输出让大容量 VecDeque 永久驻留。
const OUTPUT_QUEUE_SHRINK_THRESHOLD: usize = 64;
/// 已通知但前端迟迟未取走时，超过该时长允许补发一次通知，兜底监听器重建空窗等极端情况下的事件丢失。
const OUTPUT_NOTIFY_RESEND_AFTER: Duration = Duration::from_millis(50);

/// 有界终端输出队列：内容按字节封顶并合并相邻纯内容分片，cwd/status/PTY 尺寸等控制元数据优先保留。
/// 达到上限时丢弃最旧内容分片并插入一次 truncated 标记，避免用户误以为终端完整保留了历史。
#[derive(Debug, Default)]
pub struct TerminalOutputQueue {
    chunks: VecDeque<TerminalOutputChunk>,
    /// 仅统计内容字节；cwd/status/尺寸元数据不计入淘汰预算，保证控制信息不被内容挤掉。
    content_bytes: usize,
    /// 已因超限丢弃过内容但尚未向前端发出截断提示时为 true，下次入队时补一条 truncated 标记。
    pending_truncation_notice: bool,
    /// 最近一次通知前端拉取的时刻；前端 take 之前保持 Some，期间新入队的数据会被同一次拉取带走，无需重复通知。
    notified_at: Option<Instant>,
}

impl TerminalOutputQueue {
    pub fn new() -> Self {
        Self::default()
    }

    /// 入队后调用，返回是否需要向前端发送 terminal-output-ready。
    /// TUI 一帧重绘常被 ConPTY 拆成多次 read，逐块通知会让每块都经过一次 WebView 主线程派发事件，
    /// 与按键的 IPC 抢同一条主线程；合并为“未取走前只通知一次”后，按键回显不再在事件洪峰里排队。
    pub fn claim_notification(&mut self) -> bool {
        self.claim_notification_at(Instant::now())
    }

    fn claim_notification_at(&mut self, now: Instant) -> bool {
        match self.notified_at {
            // 上一次通知还未被前端消费且未超时：本次数据会随那次拉取一起取走。
            Some(notified_at) if now.saturating_duration_since(notified_at) < OUTPUT_NOTIFY_RESEND_AFTER => false,
            _ => {
                self.notified_at = Some(now);
                true
            }
        }
    }

    /// 入队一条纯内容分片：优先与队尾相邻内容分片合并，减少大量小 String 对象；随后按字节上限淘汰。
    pub fn push_content(&mut self, session_id: &str, content: String) {
        if content.is_empty() {
            return;
        }
        self.content_bytes = self.content_bytes.saturating_add(content.len());

        // 队尾若也是纯内容分片（无 cwd/status/尺寸），直接追加字符串；尺寸元数据是重放时序屏障，绝不能被文本吞并。
        if let Some(last) = self.chunks.back_mut() {
            if last.cwd.is_none()
                && last.status.is_none()
                && last.cols.is_none()
                && last.rows.is_none()
            {
                last.content.push_str(&content);
                self.enforce_limit();
                return;
            }
        }

        self.chunks.push_back(TerminalOutputChunk {
            session_id: session_id.to_string(),
            cwd: None,
            status: None,
            cols: None,
            rows: None,
            content,
        });
        self.enforce_limit();
    }


    /// 入队 cwd/status/PTY 尺寸等控制元数据分片；这类分片不计入内容字节预算，也不参与内容合并。
    pub fn push_meta(&mut self, chunk: TerminalOutputChunk) {
        self.chunks.push_back(chunk);
    }

    /// 超出每会话字节上限时，从最旧的内容分片开始丢弃，直到回落到上限内。
    /// cwd/status 元数据分片跳过不丢，保证淘汰内容时不丢失最新目录和连接状态。
    fn enforce_limit(&mut self) {
        let mut dropped = false;
        while self.content_bytes > OUTPUT_QUEUE_MAX_BYTES {
            // 找到最旧的一条纯内容分片丢弃；若队首是元数据则跳过它继续找下一条内容分片。
            let mut removed = false;
            for index in 0..self.chunks.len() {
                if self.chunks[index].cwd.is_none()
                    && self.chunks[index].status.is_none()
                    && self.chunks[index].cols.is_none()
                    && self.chunks[index].rows.is_none()
                {
                    let chunk = self.chunks.remove(index).expect("index in range");
                    self.content_bytes = self.content_bytes.saturating_sub(chunk.content.len());
                    dropped = true;
                    removed = true;
                    break;
                }
            }
            // 没有可丢弃的内容分片（理论上不会发生，因为超限必有内容），跳出防止死循环。
            if !removed {
                break;
            }
        }
        if dropped {
            self.pending_truncation_notice = true;
        }
    }

    /// 取走队列内容，缩短持锁时间；发生过淘汰时在最前面补一条截断提示分片。
    pub fn take(&mut self, session_id: &str) -> Vec<TerminalOutputChunk> {
        let mut drained: Vec<TerminalOutputChunk> = self.chunks.drain(..).collect();
        self.content_bytes = 0;
        // 前端已取走全部内容，之后入队的数据需要重新通知。
        self.notified_at = None;
        if self.pending_truncation_notice {
            self.pending_truncation_notice = false;
            drained.insert(
                0,
                TerminalOutputChunk {
                    session_id: session_id.to_string(),
                    cwd: None,
                    status: None,
                    cols: None,
                    rows: None,
                    content: "\r\n\x1b[2m[较早的输出因超出缓存上限已被回收]\x1b[0m\r\n".to_string(),
                },
            );
        }
        // 突发输出后 VecDeque 可能保留很大容量；清空后按阈值收缩，避免永久占用。
        if self.chunks.capacity() > OUTPUT_QUEUE_SHRINK_THRESHOLD {
            self.chunks.shrink_to(OUTPUT_QUEUE_SHRINK_THRESHOLD);
        }
        drained
    }
}

#[derive(Debug, Clone)]
pub struct RuntimeSession {
    pub session: TerminalSession,
    pub cols: u16,
    pub rows: u16,
    pub output_queue: Arc<Mutex<TerminalOutputQueue>>,
    pub control_tx: Sender<SessionControl>,
    /// 连接仍在后台握手时，关闭标签需要能阻止迟到的状态事件重新激活会话。
    pub stop_flag: Arc<AtomicBool>,
    /// agent 可见执行的占用状态；shell 线程与命令层共享同一份。
    pub agent_pty: Arc<Mutex<AgentPtyState>>,
    /// 命令结束或状态变化时唤醒等待线程，避免命令层轮询。
    pub agent_pty_signal: Arc<Condvar>,
}

#[derive(Debug, Clone)]
pub struct TunnelRuntime {
    /// 隧道所属连接 ID，用于同一 SSH 配置的多个本地监听共享会话池并在停止时清理空闲连接。
    pub connection_id: String,
    pub stop_flag: Arc<AtomicBool>,
    /// 保持共享会话池存活；最后一个隧道停止后由命令层关闭并移除池。
    pub pool: Arc<TunnelSshPool>,
}

#[derive(Debug)]
pub struct TunnelSshPool {
    /// 隧道会话池只保存 SSH 连接配置快照；连接配置更新时必须关闭旧池，避免继续使用旧主机或旧凭据。
    pub connection: ConnectionProfile,
    /// 池状态受互斥锁保护，避免网页并发请求同时创建过多 SSH 握手。
    pub inner: Mutex<TunnelSshPoolState>,
    /// 并发请求在池满或正在建连时等待该条件变量，连接归还或新连接可用时唤醒。
    pub available: Condvar,
}

#[derive(Debug)]
pub struct TunnelSshPoolState {
    /// 可承载隧道 channel 的 SSH session 列表；每个 session 可在非阻塞模式下跑多个 direct-tcpip channel。
    pub sessions: Vec<TunnelSshPoolSession>,
    /// 正在建立的 SSH session 数量，用于抑制冷启动时的握手风暴。
    pub connecting_sessions: usize,
    /// session ID 只在当前池内递增，用于 channel 结束后准确归还活跃计数。
    pub next_session_id: u64,
    /// 池关闭后不再接收新 channel，空闲 session 会立即释放。
    pub closed: bool,
}

#[derive(Clone)]
pub struct TunnelSshPoolSession {
    /// 池内 session 标识，避免 Vec 下标变化导致归还到错误 session。
    pub id: u64,
    /// 真实 SSH session；ssh2 内部有锁，非阻塞模式下可安全跨线程轮询多个 channel。
    pub session: Session,
    /// 当前 session 上正在转发的 direct-tcpip channel 数量。
    pub active_channels: usize,
    /// libssh2 的非阻塞 direct-tcpip 请求按 session 保存中间状态，同一时间只允许一个请求。
    pub opening_channel: bool,
    /// 传输失效时通知现有转发退出，并阻止继续分配新通道。
    pub failed: Arc<AtomicBool>,
}

impl std::fmt::Debug for TunnelSshPoolSession {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("TunnelSshPoolSession")
            .field("id", &self.id)
            .field("active_channels", &self.active_channels)
            .field("opening_channel", &self.opening_channel)
            .field("failed", &self.failed.load(std::sync::atomic::Ordering::Relaxed))
            .finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeOverviewMonitorControl {
    Pause,
    Resume,
    Refresh,
    Stop,
}

#[derive(Debug)]
pub struct RuntimeOverviewMonitorRuntime {
    pub subscription_id: String,
    /// 前端生成的单调代次；并发到达的旧 start 不得覆盖较新的 StrictMode/HMR 订阅。
    pub generation: u64,
    pub connection_id: String,
    pub control_tx: Sender<RuntimeOverviewMonitorControl>,
}

pub struct RuntimeDetailSshSession {
    pub session: Session,
    pub last_used_at: Instant,
}

impl std::fmt::Debug for RuntimeDetailSshSession {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("RuntimeDetailSshSession")
            .field("last_used_at", &self.last_used_at)
            .finish()
    }
}

pub struct AuxiliarySshSession {
    /// 文件管理与历史查询共用的 SSH 会话，避免每次操作都重新握手。
    pub session: Session,
    /// SFTP 子系统按需初始化；目录切换和文件读取优先复用同一个远端文件通道。
    pub sftp: Option<Sftp>,
    /// 远端 uid 到用户名的缓存，SFTP 属性刷新时不重复读取 /etc/passwd。
    pub user_names: Option<HashMap<u32, String>>,
    /// 远端 gid 到组名的缓存，SFTP 属性刷新时不重复读取 /etc/group。
    pub group_names: Option<HashMap<u32, String>>,
    /// 最近一次被文件或历史操作访问的时刻；保活守护线程据此按空闲 TTL 回收连接。
    pub last_used_at: Instant,
}

impl std::fmt::Debug for AuxiliarySshSession {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("AuxiliarySshSession")
            .field("has_sftp", &self.sftp.is_some())
            .field("has_user_names", &self.user_names.is_some())
            .field("has_group_names", &self.group_names.is_some())
            .finish()
    }
}

#[derive(Debug, Default)]
pub struct WebDavAutoSyncTrigger {
    /// 每次保存设置、导入恢复配置或应用退出时递增，唤醒定时同步线程重新评估状态。
    pub revision: u64,
    /// 每次手动全量上传成功后递增，重置下一次自动同步倒计时。
    pub manual_sync_revision: u64,
}

#[derive(Debug)]
pub struct AppState {
    pub storage: StorageService,
    pub crypto: CryptoService,
    pub webdav: WebDavService,
    /// 串行化 WebDAV 全量配置上传、恢复导入与备份清理，避免与定时同步并发冲突。
    pub webdav_sync_mutex: tauri::async_runtime::Mutex<()>,
    /// WebDAV 定时同步守护线程条件变量。
    pub webdav_auto_sync_notify: Arc<(Mutex<WebDavAutoSyncTrigger>, Condvar)>,
    pub agent_bridge: AgentBridgeRuntime,
    /// 内置 Agent 的对话运行时：登记进行中的对话并提供取消能力。
    pub agent_chat: AgentChatRuntime,
    pub sessions: Mutex<HashMap<String, RuntimeSession>>,
    /// 关闭流程只允许启动一次；后续 CloseRequested 必须放行，让 WebView 窗口正常销毁。
    pub is_shutting_down: AtomicBool,
    /// 辅助 SSH 缓存只服务文件与历史查询，不和终端 PTY 共用连接，避免文件管理阻塞键盘输入。
    pub auxiliary_sessions: Mutex<HashMap<String, Arc<Mutex<AuxiliarySshSession>>>>,
    /// 首次建立辅助连接按连接 ID 串行化，防止文件列表同时触发两次 SSH 握手。
    pub auxiliary_session_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// 运行概览监控 worker，按 Webview label 唯一登记。
    pub runtime_overview_monitors: Mutex<HashMap<String, RuntimeOverviewMonitorRuntime>>,
    /// 监控展开明细（进程/线程与连接）专用会话缓存，脱离文件管理辅助会话。
    pub runtime_detail_sessions: Mutex<HashMap<String, Arc<Mutex<RuntimeDetailSshSession>>>>,
    /// 监控明细连接锁。
    pub runtime_detail_session_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// SFTP 传输取消标记按前端任务 ID 登记；取消命令只写原子标记，不等待被占用的辅助 SSH 锁。
    pub sftp_transfer_cancellations: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// 保证 cd 状态与 shell 历史连贯。目标标签消失时在查找阶段惰性清理。
    pub agent_terminal_bindings: Mutex<HashMap<String, String>>,
    pub tunnels: Mutex<HashMap<String, TunnelRuntime>>,
    /// 串行化隧道配置与监听的读改写，避免多个 SSH 标签或手动操作重复绑定端口、覆盖状态。
    pub tunnel_operations: Mutex<()>,
    /// 在当前应用进程中记住用户主动停止的隧道，避免 SSH 重连时误启动。
    pub manually_stopped_tunnels: Mutex<std::collections::HashSet<String>>,
    /// SSH 隧道专用会话池按连接配置共享，避免每个网页请求都重新握手。
    pub tunnel_ssh_pools: Mutex<HashMap<String, Arc<TunnelSshPool>>>,
    /// SSH 保活间隔（秒，0=关闭）。后台守护线程和交互终端各自克隆一份 Arc 读取；保存设置时热更新，无需重连。
    pub ssh_keepalive_interval_sec: Arc<AtomicU64>,
}

impl AppState {
    pub fn new() -> Result<Self, AppError> {
        let storage = StorageService::new(StorageService::default_data_dir())?;
        Self::from_storage(storage)
    }

    /// 从指定存储初始化运行时；测试使用独占临时目录，避免触碰用户配置。
    pub(crate) fn from_storage(storage: StorageService) -> Result<Self, AppError> {
        let mut persisted_tunnels = storage.load_tunnels()?;
        let mut reset_status = false;
        for tunnel in &mut persisted_tunnels {
            if tunnel.has_active_status() {
                tunnel.status = "stopped".into();
                reset_status = true;
            }
        }
        if reset_status {
            storage.save_tunnels(&persisted_tunnels)?;
        }

        let crypto = CryptoService::new(storage.key_path())?;
        // 启动时读取保活间隔初值；后续保存设置时由命令层热更新该原子值。
        let keepalive_interval_sec = storage
            .load_settings(&crypto)
            .map(|settings| settings.ssh_keepalive_interval_sec as u64)
            .unwrap_or(30);
        Ok(Self {
            storage,
            crypto,
            webdav: WebDavService::new(),
            webdav_sync_mutex: tauri::async_runtime::Mutex::new(()),
            webdav_auto_sync_notify: Arc::new((
                Mutex::new(WebDavAutoSyncTrigger::default()),
                Condvar::new(),
            )),
            agent_bridge: AgentBridgeRuntime::new(),
            agent_chat: AgentChatRuntime::new(),
            sessions: Mutex::new(HashMap::new()),
            is_shutting_down: AtomicBool::new(false),
            auxiliary_sessions: Mutex::new(HashMap::new()),
            auxiliary_session_locks: Mutex::new(HashMap::new()),
            runtime_overview_monitors: Mutex::new(HashMap::new()),
            runtime_detail_sessions: Mutex::new(HashMap::new()),
            runtime_detail_session_locks: Mutex::new(HashMap::new()),
            sftp_transfer_cancellations: Mutex::new(HashMap::new()),
            agent_terminal_bindings: Mutex::new(HashMap::new()),
            tunnels: Mutex::new(HashMap::new()),
            tunnel_operations: Mutex::new(()),
            manually_stopped_tunnels: Mutex::new(std::collections::HashSet::new()),
            tunnel_ssh_pools: Mutex::new(HashMap::new()),
            ssh_keepalive_interval_sec: Arc::new(AtomicU64::new(keepalive_interval_sec)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{TerminalOutputQueue, OUTPUT_NOTIFY_RESEND_AFTER, OUTPUT_QUEUE_MAX_BYTES};
    use std::time::{Duration, Instant};

    // 前端取走之前连续入队只通知一次；取走后的下一次入队必须重新通知，否则新输出会卡在队列里。
    #[test]
    fn coalesces_notifications_until_frontend_takes_output() {
        let mut queue = TerminalOutputQueue::new();
        let start = Instant::now();
        queue.push_content("s1", "a".into());
        assert!(queue.claim_notification_at(start));
        queue.push_content("s1", "b".into());
        assert!(!queue.claim_notification_at(start + Duration::from_millis(1)));

        assert_eq!(queue.take("s1")[0].content, "ab");
        queue.push_content("s1", "c".into());
        assert!(queue.claim_notification_at(start + Duration::from_millis(2)));
    }

    // 通知迟迟未被消费（例如事件在监听器重建空窗中丢失）时，超时后允许补发，避免输出永久滞留。
    #[test]
    fn resends_notification_when_previous_one_is_stale() {
        let mut queue = TerminalOutputQueue::new();
        let start = Instant::now();
        assert!(queue.claim_notification_at(start));
        assert!(!queue.claim_notification_at(start + OUTPUT_NOTIFY_RESEND_AFTER - Duration::from_millis(1)));
        assert!(queue.claim_notification_at(start + OUTPUT_NOTIFY_RESEND_AFTER));
    }

    // 相邻纯内容分片必须合并为一个 chunk，避免大量小 String 对象。
    #[test]
    fn merges_adjacent_content_chunks() {
        let mut queue = TerminalOutputQueue::new();
        queue.push_content("s1", "hello ".into());
        queue.push_content("s1", "world".into());
        let chunks = queue.take("s1");
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].content, "hello world");
    }

    // 尺寸元数据是原始终端流的几何时间线，前后文本不能跨过它合并，取出时也必须保持独立顺序。
    #[test]
    fn keeps_terminal_size_metadata_between_content_chunks() {
        let mut queue = TerminalOutputQueue::new();
        queue.push_content("s1", "before".into());
        queue.push_meta(super::TerminalOutputChunk {
            session_id: "s1".into(),
            cwd: None,
            status: None,
            cols: Some(96),
            rows: Some(28),
            content: String::new(),
        });
        queue.push_content("s1", "after".into());

        let chunks = queue.take("s1");
        assert_eq!(chunks.len(), 3);
        assert_eq!(chunks[0].content, "before");
        assert_eq!((chunks[1].cols, chunks[1].rows), (Some(96), Some(28)));
        assert_eq!(chunks[2].content, "after");
    }

    // 超出字节上限时丢弃最旧内容并补一条截断提示；总内容不得超过上限。
    #[test]
    fn caps_bytes_and_emits_truncation_notice() {
        let mut queue = TerminalOutputQueue::new();
        // 写入 3 段各占上限一半的内容，合计 1.5 倍上限，必然触发淘汰。
        let half = "a".repeat(OUTPUT_QUEUE_MAX_BYTES / 2 + 1);
        // 用元数据分片打断合并，制造多个可独立淘汰的内容分片。
        queue.push_content("s1", half.clone());
        queue.push_meta(super::TerminalOutputChunk {
            session_id: "s1".into(),
            cwd: Some("/tmp".into()),
            status: None,
            cols: None,
            rows: None,
            content: String::new(),
        });
        queue.push_content("s1", half.clone());
        queue.push_meta(super::TerminalOutputChunk {
            session_id: "s1".into(),
            cwd: None,
            status: Some("connected".into()),
            cols: None,
            rows: None,
            content: String::new(),
        });
        queue.push_content("s1", half);

        let chunks = queue.take("s1");
        let content_bytes: usize = chunks.iter().map(|c| c.content.len()).sum();
        // 内容部分（含截断提示）不应显著超过上限；提示语很短，用 1.1 倍上限做宽松断言。
        assert!(content_bytes <= OUTPUT_QUEUE_MAX_BYTES + OUTPUT_QUEUE_MAX_BYTES / 10);
        // cwd/status 控制元数据必须保留，不能在内容淘汰时被丢掉。
        assert!(chunks.iter().any(|c| c.cwd.as_deref() == Some("/tmp")));
        assert!(chunks.iter().any(|c| c.status.as_deref() == Some("connected")));
        // 发生过淘汰，必须有一条截断提示。
        assert!(chunks.iter().any(|c| c.content.contains("已被回收")));
    }
}
