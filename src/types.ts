export type ThemeMode = 'light' | 'dark';
export type UiLanguage = 'zh-CN' | 'en-US';
/** 管理连接支持的远程协议；旧配置缺少该字段时统一按 SSH 处理。 */
export type ConnectionProtocol = 'ssh' | 'rdp';
export type SshAuthMethod = 'password' | 'privateKey';
export type SshProxyType = 'http' | 'socks5';
export type WorkspacePanel = 'files' | 'editor' | 'tunnels' | 'sync' | 'settings' | 'history';
export type SessionStatus = 'idle' | 'connecting' | 'connected' | 'stub' | 'error' | 'closed';
export type TerminalSessionKind = 'ssh' | 'local';
export type TerminalRightClickBehavior = 'disabled' | 'menu';
/** SSH 终端长行展示模式；本地终端与 TUI 始终自动换行。 */
export type TerminalLineWrapMode = 'wrap' | 'horizontal';
/** 运行状态资源明细来源；Docker 同时覆盖 Docker Compose，Podman 使用独立命令采集。 */
export type RuntimeResourceSource = 'system' | 'docker' | 'podman' | 'kubernetes';
export type RuntimeResourceMetric = 'cpu' | 'memory';
export type RuntimeResourceTarget = 'process' | 'thread';

export interface SshJumpHost {
  /** 跳板机条目稳定 id，用于表单增删排序时保持 React key 与保存结构稳定。 */
  id: string;
  /** 可选显示名，仅用于用户区分多级跳板，不参与实际 SSH 连接。 */
  name?: string;
  /** 当前跳板机的 SSH 地址；多级跳板按数组顺序逐级连接。 */
  host: string;
  port: number;
  username: string;
  authMethod: SshAuthMethod;
  password?: string;
  privateKeyPath?: string;
  privateKeyText?: string;
  passphrase?: string;
}

export interface SshProxyConfig {
  /** 代理开关关闭时保留字段但连接层忽略，便于用户临时启停配置。 */
  enabled: boolean;
  /** HTTP 表示 CONNECT 代理，SOCKS5 表示标准 SOCKS5 代理。 */
  type: SshProxyType;
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export interface ConnectionProfile {
  id: string;
  /** SSH 打开内置终端，RDP 调用 Windows 系统远程桌面客户端。 */
  protocol: ConnectionProtocol;
  name: string;
  groupPath?: string;
  host: string;
  port: number;
  username: string;
  authMethod: SshAuthMethod;
  password?: string;
  privateKeyPath?: string;
  privateKeyText?: string;
  passphrase?: string;
  /** 多级跳板按顺序串接，最后一级跳板再连目标 SSH 主机。 */
  jumpHosts?: SshJumpHost[];
  /** 代理仅作用于第一跳网络连接：无跳板时连目标，有跳板时连第一个跳板。 */
  proxy?: SshProxyConfig;
  note?: string;
}

export interface WebDavSettings {
  baseUrl: string;
  username: string;
  password: string;
  syncPassphrase: string;
  remotePath: string;
  /** 是否开启定时自动同步；默认关闭。 */
  autoSyncEnabled: boolean;
  /** 定时同步间隔时间（分钟），默认 60 分钟。 */
  autoSyncIntervalMinutes: number;
  /** 远端最多保留最近备份份数（多的删掉更早的），默认 10 份。 */
  maxBackups: number;
}

/** 后端定时同步完成或异常时向前端推送的状态事件载荷。 */
export interface WebDavAutoSyncStatusEvent {
  status: 'success' | 'warning' | 'error';
  remotePath?: string;
  prunedCount?: number;
  message?: string;
}

export interface AgentBridgeSettings {
  /** CLI 默认开启，enabled 沿用原有 MCP 开关。 */
  cliEnabled: boolean;
  enabled: boolean;
  /** 自动执行开启时全部连接跳过 GUI 审批；关闭时仅 allowedConnectionIds 中的连接自动执行。 */
  autoExecute: boolean;
  /** 仅用于 CLI 修改应用配置，独立于远程连接审批。 */
  cliConfigAutoExecute: boolean;
  /** 自动执行关闭时仍允许自动执行的连接白名单。 */
  allowedConnectionIds: string[];
  /** Agent 命令默认超时秒数，防止外部工具长时间占用远端 channel。 */
  defaultTimeoutSec: number;
  /** 单次命令最大输出字节数，超出后后端截断并标记 truncated。 */
  maxOutputBytes: number;
  /** AI 命令是否在用户可见的终端标签中执行；关闭后回到后台隐藏通道。 */
  visibleExecution: boolean;
}

/** 内置 Agent 支持的三种接口协议。 */
export type AgentProtocol = 'anthropic' | 'openai-chat' | 'openai-responses';

export interface AgentModel {
  /** 调用 API 时使用的模型 id。 */
  id: string;
  /** 界面展示名称；为空时回退显示 id。 */
  name: string;
  /** 单次回复最大 token 数。 */
  maxTokens: number;
  /** 上下文窗口大小（token），用于估算何时自动压缩。 */
  contextWindow: number;
  /** 是否支持图片等多模态输入；开启后对话输入框才允许添加图片。 */
  multimodal?: boolean;
}

/** 思考强度；default 表示不下发该参数，走模型自身默认。 */
export type AgentEffort = 'default' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** 持久化到本地的一条 AI 对话。messages 对后端不透明，由前端定义形状。 */
export interface StoredAgentConversation {
  id: string;
  title: string;
  /** 最后更新时间（毫秒时间戳）。 */
  updatedAt: number;
  providerId: string;
  modelId: string;
  messages: AgentChatMessage[];
  /** 通过会话 ID 接续而来时记录来源会话，用于展示分隔线与追溯。 */
  continuedFrom?: AgentConversationOrigin;
}

/** 接续来源会话的摘要；消息本身已复制进新会话，来源被删除也不影响继续对话。 */
export interface AgentConversationOrigin {
  id: string;
  title: string;
  providerId?: string;
  modelId?: string;
  /** 新会话开头有多少条消息来自来源会话。 */
  messageCount: number;
}

/** 一轮对话的运行参数，每次发送时携带；自动压缩属于全局设置，由后端从 AppSettings 读取。 */
export interface AgentRunOptions {
  effort: AgentEffort;
}

/** Anthropic 协议的认证头；空串为自动（先 x-api-key，被拒再试 Bearer）。 */
export type AgentAuthStyle = '' | 'x-api-key' | 'bearer';

export interface AgentProvider {
  id: string;
  name: string;
  protocol: AgentProtocol;
  baseUrl: string;
  /** 仅 Anthropic 协议使用；中转服务与 ANTHROPIC_AUTH_TOKEN 通常需要 Bearer。 */
  authStyle?: AgentAuthStyle;
  /** 是否已配置密钥（后端按密钥串是否为空归一）。 */
  hasApiKey: boolean;
  /** 明文密钥：与 WebDAV 密码同一策略，后端明文下发，可随时查看或修改。 */
  apiKey?: string;
  models: AgentModel[];
}

/** 一次工具调用在对话中的展示状态。 */
export interface AgentChatToolCall {
  id: string;
  name: string;
  arguments: unknown;
  /** 工具返回内容；尚未完成时为空。 */
  result?: string;
  isError?: boolean;
}

/** 用户消息附带的本地附件：图片以 base64 保存，文本文件保存解码后的正文。 */
export type AgentChatAttachment =
  | {
      kind: 'image';
      id: string;
      name: string;
      /** 来源路径（Windows 原样格式）；粘贴的截图没有路径。 */
      path?: string;
      mediaType: string;
      /** 不带 data: 前缀的 base64 数据。 */
      data: string;
      width: number;
      height: number;
      size: number;
    }
  | {
      kind: 'text';
      id: string;
      name: string;
      path?: string;
      content: string;
      /** 文件过大只读取了开头部分。 */
      truncated: boolean;
      /** 由超长粘贴折叠而来的文本块，展示为字数而不是文件大小。 */
      pasted?: boolean;
      size: number;
    };

/** 后端读取本地附件的结果：可直接解码的文本给 text，图片或 GBK 等本地编码文本给 base64 data。 */
export interface LocalAgentAttachmentFile {
  path: string;
  name: string;
  size: number;
  kind: 'image' | 'text';
  mediaType: string;
  text?: string;
  data?: string;
  truncated: boolean;
}

/** 助手消息按到达顺序保存的展示片段；文本段与工具段交替，渲染据此还原「先工具、后总结」的真实顺序。 */
export type AgentChatPart =
  | { type: 'text'; text: string }
  | { type: 'tool'; call: AgentChatToolCall };

export interface AgentChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  toolCalls: AgentChatToolCall[];
  /** 有序的展示片段；缺省时（旧存档）按 content 在前、toolCalls 在后兜底。 */
  parts?: AgentChatPart[];
  /** 用户消息附带的图片与文本文件。 */
  attachments?: AgentChatAttachment[];
}

export type UpdateChannel = 'github' | 'cnb';

export interface AppSettings {
  uiLanguage: UiLanguage;
  themeMode: ThemeMode;
  /** 更新检测成功后自动保存来源，安装包与字体包沿用此渠道。 */
  updateChannel: UpdateChannel;
  /** 进程/线程和连接展开明细的刷新频率；概览固定每秒由后端推送。 */
  runtimeResourceRefreshIntervalSec: number;
  /** 内存行展开后的资源明细默认来源，容器环境可切到 Docker/Compose、Podman 或 K8s。 */
  runtimeResourceSource: RuntimeResourceSource;
  /** SSH 保活间隔（秒），0 表示关闭；作用于交互终端、文件/状态辅助会话与隧道池会话。 */
  sshKeepaliveIntervalSec: number;
  /** 终端英文字体优先用于 ASCII、数字和常见符号。 */
  shellLatinFontFamily: string;
  /** 终端中文字体优先用于 CJK 字符，避免中英文宽度互相影响。 */
  shellCjkFontFamily: string;
  /** 旧配置兼容字段；保存时会同步为中英文字体组合。 */
  shellFontFamily: string;
  shellFontSize: number;
  /** 终端行高倍数；xterm 要求 >= 1，本地默认 1.18。 */
  shellLineHeight: number;
  /** 右侧 AI 对话英文字体；为空表示跟随终端英文字体。 */
  agentChatLatinFontFamily?: string;
  /** 右侧 AI 对话中文字体；为空表示跟随终端中文字体。 */
  agentChatCjkFontFamily?: string;
  /** 右侧 AI 对话字体大小（px）；0 表示跟随终端字体大小。 */
  agentChatFontSize?: number;
  /** 右侧 AI 对话正文行高倍数；与终端行高相互独立，不跟随终端。 */
  agentChatLineHeight?: number;
  /** 内置 AI 对话是否在上下文接近上限时自动压缩较早历史。 */
  agentChatAutoCompact?: boolean;
  /** 自动压缩触发阈值，占模型上下文窗口的比例（0.3~0.95）。 */
  agentChatCompactThreshold?: number;
  /** 粘贴文本超过该字数时折叠为文本块；0 表示关闭。 */
  agentChatPasteBlockThreshold?: number;
  /** 全局界面英文字体；为空表示跟随终端英文字体。 */
  uiLatinFontFamily?: string;
  /** 全局界面中文字体；为空表示跟随终端中文字体。 */
  uiCjkFontFamily?: string;
  /** 全局系统界面字号（px）；0 表示默认 15px。 */
  uiFontSize?: number;
  terminalBackground: string;
  terminalForeground: string;
  accentColor: string;
  backgroundImage?: string;
  /** 终端背景图透明度，0 表示不可见，1 表示原图完全显示。 */
  terminalBackgroundImageOpacity?: number;
  /** 终端背景图填充方式，仅作用于终端区域。 */
  terminalBackgroundImageFit?: 'cover' | 'contain' | 'stretch' | 'tile' | 'center';
  /** 关闭终端右键菜单后，右键不触发任何操作。 */
  terminalRightClickBehavior: TerminalRightClickBehavior;
  /** SSH 终端长行展示方式；本地终端与 TUI 不读取该设置，始终按窗口自动换行。 */
  terminalLineWrapMode: TerminalLineWrapMode;
  /** 选中终端文本时，自动高亮可滚动缓冲区中完全一致的匹配内容。 */
  terminalMatchSelection: boolean;
  /** 区分命令输入与输出：提示符后的命令文字略微加粗，并在左侧用竖条标记命令行。 */
  terminalCommandInputHighlight: boolean;
  /** 命令输入文字颜色（#rrggbb）；保持默认值时深浅主题各自使用配套的默认色。 */
  terminalCommandInputColor: string;
  /** 命令输入文字是否略微加粗。 */
  terminalCommandInputBold: boolean;
  /** 终端左侧行号栏是否显示行号；软换行的续行以 - 占位。 */
  terminalGutterShowLineNumber: boolean;
  /** 终端左侧行号栏是否显示每行到达时刻的时间戳。 */
  terminalGutterShowTimestamp: boolean;
  compactSidebar: boolean;
  showCommandGhost: boolean;
  /** 本地终端任务完成或等待用户输入时是否发送系统提醒。 */
  localTerminalNotificationEnabled?: boolean;
  /** 为 true 时仅在窗口后台或非当前激活标签时发送系统提醒。 */
  localTerminalNotificationOnlyWhenBackground?: boolean;
  /** 连接管理中显式维护的分组路径；即使分组下暂无连接，也需要持久保留。 */
  connectionGroups: string[];
  /** 连接列表的人工排序；旧配置没有该字段时按连接文件原顺序兜底。 */
  connectionOrder: string[];
  quickCommands: string[];
  webdav: WebDavSettings;
  agentBridge: AgentBridgeSettings;
}

export interface TerminalSession {
  id: string;
  /** 会话来源决定是否启用 SSH 文件、运行状态和隧道面板。 */
  kind: TerminalSessionKind;
  connectionId: string;
  /** 本地终端启动项 id 用于重开和复制信息，SSH 会话为空。 */
  localProfileId?: string;
  /** 本地终端实际启动命令，用于前端识别全屏 TUI 类命令并套用专用渲染策略。 */
  localCommand?: string;
  title: string;
  status: SessionStatus;
  cwd?: string;
  /** 本地终端程序通过窗口标题序列报告的会话主题（如 Claude Code 的对话摘要），仅用于标签提示。 */
  terminalTopic?: string;
}

export interface TerminalOutputChunk {
  sessionId: string;
  /** 远端 Shell 当前目录；为空时表示这是一段普通终端输出。 */
  cwd?: string;
  /** 会话状态由后端结构化回传，前端只更新标签图标，不写入终端正文。 */
  status?: SessionStatus;
  /** 后端 PTY 初建或 resize 真正生效后的列数；与 rows 成对出现并先于对应输出入队。 */
  cols?: number;
  /** 后端 PTY 初建或 resize 真正生效后的行数；缓存重放据此还原当时的解析几何。 */
  rows?: number;
  content: string;
}

export interface RemoteFileEntry {
  name: string;
  path: string;
  isDir: boolean;
  isSymlink?: boolean;
  size: number;
  modifiedAt?: string;
  /** 权限文本遵循类 Unix rwx 格式，用于文件表格紧凑扫描。 */
  permissions?: string;
  /** SFTP 通常只返回 uid，这里优先展示可读名称，缺失时前端保持占位。 */
  owner?: string;
  /** SFTP 通常只返回 gid，这里优先展示可读名称，缺失时前端保持占位。 */
  group?: string;
}

export interface FileTransferSummary {
  /** 普通文件数量；目录内文件会计入此值。 */
  files: number;
  /** 目录数量；空目录也会计入此值。 */
  directories: number;
  /** 已复制字节数，后端递归统计。 */
  bytes: number;
  /** 传输根目标路径列表，用于状态栏展示和问题定位。 */
  destinations: string[];
}

export interface SftpTransferProgress {
  /** 与前端进度卡片共用的任务 ID，用于并发传输时精确路由事件。 */
  transferId: string;
  direction: 'upload' | 'download';
  /** preparing 正在统计目录总量，此时不能展示伪造百分比。 */
  phase: 'preparing' | 'transferring';
  transferredBytes: number;
  totalBytes: number;
  files: number;
  directories: number;
  /** 后端滑动窗口估算的实时传输速率（字节/秒），用于右下角悬浮条展示。 */
  bytesPerSecond?: number;
}

export interface RemoteDragEntryInput {
  path: string;
  name: string;
  isDir: boolean;
  isSymlink?: boolean;
  size: number;
  modifiedAt?: string;
}

export interface RemoteDragOutcome {
  dropped: boolean;
  startedAsync: boolean;
}

export interface SftpDragDownloadStateEvent {
  transferId: string;
  title: string;
  status: 'started' | 'completed' | 'cancelled' | 'error';
  message?: string;
}

export interface RuntimePercentMetric {
  percent: number | null;
}

export interface RuntimeCpuCore {
  name: string;
  percent: number;
}

export interface RuntimeMemoryMetric {
  percent: number | null;
  usedKib: number | null;
  totalKib: number | null;
}

export interface RuntimeStorageMetric {
  percent: number | null;
  mount: string;
  usedKib: number | null;
  totalKib: number | null;
}

export interface RuntimeConnectionMetric {
  tcpEstablished: number | null;
  sshEstablished: number | null;
}

export interface RuntimeOverviewSnapshot {
  schemaVersion: number;
  host: string;
  os: string;
  primaryAddress: string | null;
  capturedAt: string;
  cpu: RuntimePercentMetric;
  cpuCores: RuntimeCpuCore[];
  memory: RuntimeMemoryMetric;
  storage: RuntimeStorageMetric;
  connections: RuntimeConnectionMetric;
  uptimeSeconds: number | null;
}

export type RuntimeOverviewEvent =
  | {
      kind: 'snapshot';
      subscriptionId: string;
      connectionId: string;
      sequence: number;
      snapshot: RuntimeOverviewSnapshot;
    }
  | {
      kind: 'error';
      subscriptionId: string;
      connectionId: string;
      sequence: number;
      attemptedAt: string;
      message: string;
      retryInMs: number;
    };

export interface RuntimeResourceUsageRequest {
  source: RuntimeResourceSource;
  metric: RuntimeResourceMetric;
  target: RuntimeResourceTarget;
  limit: number;
}

export interface RuntimeResourceUsageItem {
  rank: number;
  id: string;
  name: string;
  context: string;
  cpu: string;
  memory: string;
  detail: string;
  cpuPercent?: number;
  memoryPercent?: number;
}

export interface RuntimeResourceUsage {
  source: RuntimeResourceSource;
  metric: RuntimeResourceMetric;
  target: RuntimeResourceTarget;
  items: RuntimeResourceUsageItem[];
  capturedAt: string;
  error?: string;
}

// 连接明细展开区的单条 ESTABLISHED 连接；isSsh 标记本地端口命中最终 sshd 端口的管理连接。
export interface RuntimeConnectionItem {
  local: string;
  remote: string;
  isSsh: boolean;
}

// 连接明细的后端响应；total 为远端 ESTABLISHED 总数，超出单次输出上限时用它提示剩余条数。
export interface RuntimeConnectionList {
  items: RuntimeConnectionItem[];
  total: number;
  capturedAt: string;
  error?: string;
}

export interface EditorDocument {
  connectionId: string;
  path: string;
  content: string;
  language: string;
  dirty: boolean;
}

export interface TunnelRecord {
  id: string;
  connectionId: string;
  name: string;
  bindAddress: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  /** checking=等待首次检查，running=目标可达，unreachable=目标不可达且将重试，error=启动失败。 */
  status: 'checking' | 'running' | 'unreachable' | 'stopped' | 'stub' | 'error';
}

export interface TunnelOpenRequest {
  connectionId: string;
  name: string;
  bindAddress: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
}

// 隧道编辑必须携带已有记录 id，其余字段沿用新增请求，便于后端按同一套规则校验端点。
export interface TunnelUpdateRequest extends TunnelOpenRequest {
  id: string;
}

export interface TunnelDraft {
  // 表单草稿保留 id 与连接 id，用来区分新增/编辑，并避免切换活动连接时误保存到其他连接。
  id: string;
  connectionId: string;
  name: string;
  bindAddress: string;
  localPort: number | '';
  remoteHost: string;
  remotePort: number | '';
}

export interface HistoryEntry {
  id: string;
  connectionId?: string;
  command: string;
  executedAt: string;
}

/** 一次升级覆盖的正式版本说明，后端按语义版本从新到旧排序。 */
export interface UpdateReleaseNotes {
  version: string;
  releaseUrl: string;
  publishedAt?: string;
  body?: string;
}

export interface UpdateCheckResult {
  channel: UpdateChannel;
  currentVersion: string;
  latestVersion: string;
  releaseName?: string;
  releaseUrl: string;
  publishedAt?: string;
  updateAvailable: boolean;
  // 签名附件齐全且当前为匹配的 Windows 安装版时开启应用内安装。
  canUpdateInPlace: boolean;
  installerAssetName?: string;
  installerDownloadUrl?: string;
  installerSize?: number;
  releaseBody?: string;
  // 保留最新版本的兼容字段，同时提供完整升级区间；加载失败不能阻断下载。
  releases: UpdateReleaseNotes[];
  releaseHistoryComplete: boolean;
}

/** 后端校验通过后返回的应用内字体字形；path 不会指向系统字体目录。 */
export interface FontPackFace {
  family: string;
  weight: string;
  style: string;
  path: string;
}

/** 字体资源包独立于应用版本持久化，missing/invalid 时 faces 必须为空。 */
export interface FontPackStatus {
  id: string;
  version: string;
  state: 'missing' | 'ready' | 'invalid';
  installedSizeBytes: number;
  downloadSizeBytes: number;
  downloadUrl: string;
  faces: FontPackFace[];
}

/** 系统字体目录项；family 用于保存和渲染，本地化名称只用于设置页展示和搜索。 */
export interface SystemFontFamily {
  family: string;
  localizedNames: Record<string, string>;
}

/** 大文件下载进度由 Rust 节流后推送，避免每个网络分片都触发 React 更新。 */
export interface DownloadProgress {
  downloadedBytes: number;
  totalBytes?: number;
  percent?: number;
}

export interface LocalTerminalShellConfig {
  id: string;
  name: string;
  command: string;
  args?: string[];
  icon?: string;
  enabled: boolean;
}

export interface LocalTerminalCommand {
  id: string;
  name: string;
  command: string;
  icon?: string;
  /** 是否为内置项（仅 shell 为内置占位项；预设命令列表中的所有命令项均可由用户自由编辑与删除）。 */
  builtIn: boolean;
}

export interface LocalTerminalProfile {
  id: string;
  title: string;
  cwd: string;
  command: string;
  lastUsedAt: string;
}

export interface LocalTerminalSettings {
  shellPath: string;
  /** 预设命令与交互式启动默认使用的系统终端 id；为空表示自动采用已开启的第一个系统终端。 */
  defaultShellId: string;
  shells?: LocalTerminalShellConfig[];
  commands: LocalTerminalCommand[];
  profiles: LocalTerminalProfile[];
}

// 收藏命令项定义
export interface FavoriteCommand {
  id: string;
  command: string;
  remark?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface BootstrapState {
  settings: AppSettings;
  localTerminals: LocalTerminalSettings;
  connections: ConnectionProfile[];
  history: HistoryEntry[];
  sessions: TerminalSession[];
  tunnels: TunnelRecord[];
  favoriteCommands?: FavoriteCommand[];
}

export interface AgentBridgeStatus {
  cliEnabled: boolean;
  enabled: boolean;
  running: boolean;
  port?: number;
  token?: string;
  discoveryPath: string;
  cliCommand: string;
  mcpCommand: string;
  /** 生命周期独立于 GUI 与 dev target 的 stdio CLI，Codex 会话可跨 MyTerminal 重启继续复用。 */
  cliPath?: string;
  // 当前实际数据目录，前端将它作为旧版固定发现兜底；多实例默认通过全局注册表选择最新健康 Broker。
  dataDir: string;
}

export interface AgentBridgeRequest {
  id: string;
  kind: 'run_command' | 'file_write' | 'file_upload' | 'file_download' | 'file_delete' | 'file_rename' | 'file_mkdir' | string;
  status: 'pending' | 'running' | 'completed' | 'rejected' | 'error' | string;
  connectionId: string;
  sessionId?: string;
  title: string;
  command?: string;
  path?: string;
  newPath?: string;
  contentPreview?: string;
  logs: string[];
  result?: unknown;
  error?: string;
  createdAt: string;
  updatedAt: string;
  /** 内置 AI 对话发起的审批会带对话 ID；外部 MCP 请求为空。 */
  conversationId?: string;
  /** 发起审批的工具调用 ID，用于把审批操作准确显示在原工具卡片中。 */
  toolCallId?: string;
}

export interface ConnectionDraft {
  id: string;
  /** 类型切换会同步调整常用端口，但用户手工填写的非默认端口必须保留。 */
  protocol: ConnectionProtocol;
  name: string;
  groupPath: string;
  host: string;
  port: number;
  username: string;
  authMethod: SshAuthMethod;
  password: string;
  privateKeyPath: string;
  privateKeyText: string;
  passphrase: string;
  /** 表单草稿中的跳板机保留敏感字段明文，保存前由后端加密落盘。 */
  jumpHosts: SshJumpHost[];
  /** 表单草稿中的代理配置支持临时关闭但保留输入值。 */
  proxy: SshProxyConfig;
  note?: string;
}
