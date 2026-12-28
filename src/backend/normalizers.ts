//! 前后端契约输入的统一规范化规则，所有真实调用与浏览器回退共用同一边界。

import type {
  AppSettings,
  ConnectionProfile,
  FavoriteCommand,
  LocalTerminalSettings,
  SshJumpHost,
  SshProxyConfig,
  TunnelOpenRequest,
} from "../types";
import {
  getLocalTerminalStartupOptions,
  resolveLocalTerminalStartupCommand,
} from '../domain/settings/localTerminal';
import { normalizeTerminalCommandInputColor } from '../domain/settings/commandInputColor';
import { defaultSettings } from '../domain/settings/defaults';
import { normalizeWebDavSettings } from '../domain/settings/webdav';

export const isTauriRuntime = () =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export const nowIso = () => new Date().toISOString();

const clampInteger = (
  value: number,
  min: number,
  max: number,
  fallback: number,
) => {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.trunc(value)));
};

export const clampU16 = (value: number, fallback: number) =>
  clampInteger(value, 0, 65535, fallback);
const clampPort = (value: number, fallback = 22) =>
  clampInteger(value, 1, 65535, fallback);
const clampFontSize = (value: number, fallback = 15) =>
  clampInteger(value, 8, 48, fallback);
// 行高是小数倍数，不能复用取整的 clampInteger；xterm 对 lineHeight < 1 会直接抛错，下限锁死在 1。
const clampLineHeight = (value: number | undefined, fallback: number) => {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) {
    return fallback;
  }
  // 保留两位小数，避免浮点误差写进配置文件。
  return Math.round(Math.min(2.5, Math.max(1, numericValue)) * 100) / 100;
};
// 进程/线程和连接明细是独立接口，默认 3 秒；概览固定每秒由 Rust worker 推送。
const clampResourceRefreshInterval = (value: number, fallback = 3) =>
  clampInteger(value, 1, 300, fallback);
const clampRatio = (value: number | undefined, fallback: number) => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(1, Math.max(0, value));
};

const terminalBackgroundImageFits = new Set<
  AppSettings["terminalBackgroundImageFit"]
>(["cover", "contain", "stretch", "tile", "center"]);
// 长行展示模式只接受前端枚举值，旧配置或手动编辑错误时回落到自动换行。
const terminalLineWrapModes = new Set<AppSettings["terminalLineWrapMode"]>([
  "wrap",
  "horizontal",
]);
// 资源来源白名单与设置下拉、Rust 远端采集分支保持一致，防止 Podman 配置在加载时被回退成系统进程。
const runtimeResourceSources = new Set<AppSettings["runtimeResourceSource"]>([
  "system",
  "docker",
  "podman",
  "kubernetes",
]);

const normalizeSingleFontFamily = (value: string) => {
  // 旧配置可能保存过一整串 fallback 字体；设置页只展示和保存用户明确选择的单个字体。
  let firstFont = value
    .split(",")
    .map((item) => item.trim().replace(/^['"]|['"]$/g, ""))
    .find(Boolean);
  // 历史默认细体自动升级为标准常规体
  if (firstFont === "JetBrains Mono Light") {
    firstFont = "JetBrains Mono";
  }
  return firstFont ?? "JetBrains Mono";
};

// 中英文字体拆分后仍同步旧字段，避免旧配置、Monaco 编辑器和旧版本数据读取到空字体。
const normalizeFontPair = (settings: AppSettings) => {
  const legacyFontFamily = normalizeSingleFontFamily(
    settings.shellFontFamily ?? "JetBrains Mono",
  );
  const shellLatinFontFamily = normalizeSingleFontFamily(
    settings.shellLatinFontFamily ?? legacyFontFamily,
  );
  const shellCjkFontFamily = normalizeSingleFontFamily(
    settings.shellCjkFontFamily ?? shellLatinFontFamily,
  );
  return {
    shellLatinFontFamily,
    shellCjkFontFamily,
    // 旧字段保留为 CSS 字体族组合，供编辑器和旧版本配置继续读取。
    shellFontFamily: [shellLatinFontFamily, shellCjkFontFamily]
      .filter((fontFamily, index, array) => array.indexOf(fontFamily) === index)
      .join(", "),
  };
};

export const normalizeRuntimeResourceSource = (
  value: unknown,
): AppSettings["runtimeResourceSource"] => {
  // 旧配置可能保存过 auto/compose；auto 不再展示，按系统进程处理，compose 由 Docker 覆盖。
  if (value === "compose") {
    return "docker";
  }
  return runtimeResourceSources.has(
    value as AppSettings["runtimeResourceSource"],
  )
    ? (value as AppSettings["runtimeResourceSource"])
    : "system";
};

const trimToUndefined = (value?: string) => {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
};

const keepTextIfPresent = (value?: string) => {
  if (typeof value !== "string") {
    return undefined;
  }

  return value.trim() ? value : undefined;
};

// 跳板机作为连接链路的一部分，保存和测试前必须按主连接同一规则整理认证与端口。
const normalizeJumpHost = (jumpHost: SshJumpHost): SshJumpHost => {
  const authMethod =
    jumpHost.authMethod === "privateKey" ? "privateKey" : "password";
  return {
    id: jumpHost.id,
    name: trimToUndefined(jumpHost.name),
    host: jumpHost.host.trim(),
    port: clampPort(jumpHost.port),
    username: jumpHost.username.trim(),
    authMethod,
    password: authMethod === "password" ? (jumpHost.password ?? "") : undefined,
    privateKeyPath:
      authMethod === "privateKey"
        ? trimToUndefined(jumpHost.privateKeyPath)
        : undefined,
    privateKeyText:
      authMethod === "privateKey"
        ? keepTextIfPresent(jumpHost.privateKeyText)
        : undefined,
    passphrase:
      authMethod === "privateKey"
        ? keepTextIfPresent(jumpHost.passphrase)
        : undefined,
  };
};

// 代理配置只作用在第一跳，关闭时仍随连接保存，便于用户临时启停。
export const normalizeProxyConfig = (proxy?: SshProxyConfig): SshProxyConfig => ({
  enabled: Boolean(proxy?.enabled),
  type: proxy?.type === "http" ? "http" : "socks5",
  host: proxy?.host?.trim() ?? "",
  port: clampPort(proxy?.port ?? 1080, 1080),
  username: trimToUndefined(proxy?.username),
  password: keepTextIfPresent(proxy?.password),
});

export const normalizeSettings = (settings: AppSettings): AppSettings => ({
  ...settings,
  // 旧配置和未知渠道均回到 GitHub，避免导入配置后失去下载来源。
  updateChannel: settings.updateChannel === 'cnb' ? 'cnb' : 'github',
  ...normalizeFontPair(settings),
  shellFontSize: clampFontSize(settings.shellFontSize),
  shellLineHeight: clampLineHeight(settings.shellLineHeight, 1.18),
  // AI 对话字体为空表示跟随终端字体，字号 0 表示跟随终端字号；避免升级后对话区观感突变。
  agentChatLatinFontFamily: trimToUndefined(settings.agentChatLatinFontFamily),
  agentChatCjkFontFamily: trimToUndefined(settings.agentChatCjkFontFamily),
  // 全局界面 UI 字体为空表示跟随终端字体；缺省直接回落到终端中英文字体。
  uiLatinFontFamily: trimToUndefined(settings.uiLatinFontFamily),
  uiCjkFontFamily: trimToUndefined(settings.uiCjkFontFamily),
  uiFontSize: (() => {
    const value = Math.round(Number(settings.uiFontSize));
    if (!Number.isFinite(value) || value <= 0) {
      return 0;
    }
    return Math.min(24, Math.max(10, value));
  })(),
  // 对话行高与终端行高相互独立，没有“0 表示跟随”的语义，缺省直接回落到正文默认值。
  agentChatLineHeight: clampLineHeight(settings.agentChatLineHeight, 1.6),
  agentChatFontSize: (() => {
    const value = Math.round(Number(settings.agentChatFontSize));
    if (!Number.isFinite(value) || value <= 0) {
      return 0;
    }
    return clampFontSize(value);
  })(),
  // 旧配置没有压缩字段时按默认开启；阈值钳制在设置页滑块范围内，按 1% 取整避免浮点误差让“有修改”误判。
  agentChatAutoCompact: settings.agentChatAutoCompact !== false,
  agentChatCompactThreshold: (() => {
    const value = Number(settings.agentChatCompactThreshold);
    if (!Number.isFinite(value) || value <= 0) {
      return 0.65;
    }
    return Math.round(Math.min(0.95, Math.max(0.3, value)) * 100) / 100;
  })(),
  // 旧配置没有该字段时用默认 500；0 表示关闭，负数和非法值回落到默认。
  agentChatPasteBlockThreshold: (() => {
    const value = Math.round(Number(settings.agentChatPasteBlockThreshold));
    if (!Number.isFinite(value) || value < 0) {
      return 500;
    }
    return Math.min(1_000_000, value);
  })(),
  runtimeResourceRefreshIntervalSec: clampResourceRefreshInterval(
    settings.runtimeResourceRefreshIntervalSec,
  ),
  runtimeResourceSource: normalizeRuntimeResourceSource(
    settings.runtimeResourceSource,
  ),
  // SSH 保活间隔：0 表示关闭；否则夹在 10~300 秒之间，避免过于频繁或形同虚设。
  sshKeepaliveIntervalSec: (() => {
    const value = Math.round(Number(settings.sshKeepaliveIntervalSec));
    if (!Number.isFinite(value) || value <= 0) {
      return 0;
    }
    return Math.min(300, Math.max(10, value));
  })(),
  terminalBackgroundImageOpacity: clampRatio(
    settings.terminalBackgroundImageOpacity,
    0.18,
  ),
  terminalBackgroundImageFit: terminalBackgroundImageFits.has(
    settings.terminalBackgroundImageFit,
  )
    ? settings.terminalBackgroundImageFit
    : "cover",
  // 旧版选择直接粘贴的用户原先不显示菜单，升级后保持关闭，右键不再读取剪贴板。
  terminalRightClickBehavior:
    ['disabled', 'paste'].includes(settings.terminalRightClickBehavior)
      ? 'disabled'
      : defaultSettings.terminalRightClickBehavior,
  // 旧配置没有长行展示字段时保持原来的自动换行，避免升级后突然改变终端布局。
  terminalLineWrapMode: terminalLineWrapModes.has(settings.terminalLineWrapMode)
    ? settings.terminalLineWrapMode
    : "wrap",
  // 旧配置没有匹配高亮字段时默认开启，符合新版本的终端阅读体验。
  terminalMatchSelection: settings.terminalMatchSelection !== false,
  // 旧配置没有命令输入区分字段时默认开启。
  terminalCommandInputHighlight: settings.terminalCommandInputHighlight !== false,
  // 旧配置或手改出的非法颜色回落到默认色，只修正这一项，不影响其它设置。
  terminalCommandInputColor: normalizeTerminalCommandInputColor(settings.terminalCommandInputColor),
  terminalCommandInputBold: settings.terminalCommandInputBold !== false,
  // 旧配置没有行号栏字段时默认显示，避免升级后左侧信息突然消失。
  terminalGutterShowLineNumber: settings.terminalGutterShowLineNumber !== false,
  terminalGutterShowTimestamp: settings.terminalGutterShowTimestamp !== false,
  // 旧配置没有本地终端通知开关时默认开启，并默认仅在后台/非当前标签时提醒。
  localTerminalNotificationEnabled: settings.localTerminalNotificationEnabled !== false,
  localTerminalNotificationOnlyWhenBackground:
    settings.localTerminalNotificationOnlyWhenBackground !== false,
  // 分组和连接排序来自用户拖拽结果，规范化时只去重清洗，不再按字母重新排序。
  connectionGroups: Array.from(
    new Set(
      (settings.connectionGroups ?? [])
        .map((groupPath) =>
          groupPath
            .trim()
            .replace(/\\/g, "/")
            .replace(/^\/+|\/+$/g, "")
            .replace(/\/+/g, "/"),
        )
        .filter(Boolean),
    ),
  ),
  connectionOrder: Array.from(
    new Set((settings.connectionOrder ?? []).filter(Boolean)),
  ),
  quickCommands: settings.quickCommands ?? [],
  webdav: normalizeWebDavSettings(settings.webdav),
  agentBridge: {
    cliEnabled: settings.agentBridge?.cliEnabled ?? true,
    enabled: Boolean(settings.agentBridge?.enabled),
    autoExecute: Boolean(settings.agentBridge?.autoExecute),
    cliConfigAutoExecute: settings.agentBridge?.cliConfigAutoExecute === true,
    allowedConnectionIds: Array.from(
      new Set(settings.agentBridge?.allowedConnectionIds ?? []),
    ),
    defaultTimeoutSec: Math.min(
      3600,
      Math.max(1, Number(settings.agentBridge?.defaultTimeoutSec) || 60),
    ),
    maxOutputBytes: Math.min(
      10_000_000,
      Math.max(1024, Number(settings.agentBridge?.maxOutputBytes) || 200_000),
    ),
    // 旧配置没有该字段时按默认开启处理，保持与后端 default 一致。
    visibleExecution: settings.agentBridge?.visibleExecution ?? true,
  },
});

export const normalizeConnection = (
  connection: ConnectionProfile,
): ConnectionProfile => {
  // 旧连接没有 protocol；RDP 只保留密码认证和目标端点，不能把 SSH 私钥、跳板或代理误传给后端。
  const protocol = connection.protocol === "rdp" ? "rdp" : "ssh";
  const authMethod =
    protocol === "rdp"
      ? "password"
      : connection.authMethod === "privateKey"
        ? "privateKey"
        : "password";
  return {
    ...connection,
    protocol,
    groupPath: trimToUndefined(connection.groupPath)
      ?.replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, ""),
    port: clampPort(connection.port, protocol === "rdp" ? 3389 : 22),
    authMethod,
    password:
      authMethod === "privateKey" ? undefined : (connection.password ?? ""),
    privateKeyPath:
      authMethod === "privateKey"
        ? trimToUndefined(connection.privateKeyPath)
        : undefined,
    privateKeyText:
      authMethod === "privateKey"
        ? keepTextIfPresent(connection.privateKeyText)
        : undefined,
    passphrase:
      authMethod === "privateKey"
        ? keepTextIfPresent(connection.passphrase)
        : undefined,
    jumpHosts:
      protocol === "ssh" && Array.isArray(connection.jumpHosts)
        ? connection.jumpHosts.map((jumpHost) => normalizeJumpHost(jumpHost))
        : [],
    proxy:
      protocol === "ssh"
        ? normalizeProxyConfig(connection.proxy)
        : normalizeProxyConfig(undefined),
  };
};

// 隧道请求在进入 Tauri IPC 前统一清洗端点，避免前后端对空监听地址和端口默认值理解不一致。
export const normalizeTunnelRequest = (
  request: TunnelOpenRequest,
): TunnelOpenRequest => ({
  ...request,
  bindAddress: trimToUndefined(request.bindAddress) ?? "127.0.0.1",
  name: request.name.trim(),
  remoteHost: request.remoteHost.trim(),
  localPort: clampPort(request.localPort, 15432),
  remotePort: clampPort(request.remotePort, 5432),
});

// 本地终端配置在 Web stub 和 Tauri 后端之间保持同一套归一化规则，历史启动项按可选列表回退。
export const normalizeLocalTerminalSettings = (
  settings: LocalTerminalSettings,
): LocalTerminalSettings => {
  // 内置命令只强制补齐“本地终端”（id == "shell"），避免旧配置缺失本地终端，其余内置命令被删除后不强行补齐。
  const defaultCommands: LocalTerminalSettings["commands"] = [
    { id: "shell", name: "本地终端", command: "", builtIn: true },
  ];
  const commandMap = new Map<
    string,
    LocalTerminalSettings["commands"][number]
  >();
  [...(settings.commands ?? []), ...defaultCommands].forEach((item) => {
    const command = item.command.trim();
    const name = item.name.trim() || command || "本地终端";
    if (!command && !item.builtIn) {
      return;
    }
    const id = item.id.trim() || command || "shell";
    if (!commandMap.has(id)) {
      commandMap.set(id, {
        id,
        name,
        command,
        icon: item.icon?.trim() || undefined,
        builtIn: Boolean(item.builtIn),
      });
    }
  });

  const shells = (settings.shells ?? [])
    .map((shell) => {
      const rawName = shell.name.trim() || shell.id;
      // 历史缓存平滑升级：将旧版持久化名称 "PowerShell" 或 "Windows PowerShell" 自动转换为 "PowerShell 5"
      const normalizedName = (rawName === 'Windows PowerShell' || rawName === 'PowerShell')
        ? 'PowerShell 5'
        : rawName;
      let normalizedIcon = shell.icon?.trim() || undefined;
      // 历史缓存纠偏：名称为 WSL 的通用系统终端项统一使用通用的 /icons/wsl.svg 图标
      if (normalizedName === 'WSL') {
        normalizedIcon = '/icons/wsl.svg';
      }
      return {
        id: shell.id.trim(),
        name: normalizedName,
        command: shell.command.trim(),
        args: Array.isArray(shell.args) ? shell.args.map((arg) => String(arg)) : [],
        icon: normalizedIcon,
        enabled: shell.enabled !== false,
      };
    })
    .filter((shell) => shell.id && shell.command);

  // 历史命令必须来自当前可选列表，删除预设或关闭系统终端后同步修正内部值与标题。
  const commands = Array.from(commandMap.values());
  const startupOptions = getLocalTerminalStartupOptions({ shells, commands });
  const profiles = (settings.profiles ?? [])
    .map((profile) => ({
      ...profile,
      id: profile.id?.trim() || crypto.randomUUID(),
      cwd: profile.cwd.trim(),
      command: profile.command.trim(),
      lastUsedAt: profile.lastUsedAt || "",
    }))
    .filter((profile) => profile.cwd)
    .map((profile) => {
      const command = resolveLocalTerminalStartupCommand(profile.command, startupOptions);
      const title = command ? `${command} · ${profile.cwd}` : profile.cwd;
      return {
        ...profile,
        command,
        // 只在命令回退时替换旧标题，保留有效历史的已有标题。
        title: command !== profile.command ? title : profile.title?.trim() || title,
      };
    });

  return {
    shellPath: settings.shellPath?.trim() ?? "",
    // 默认终端只保存 id 引用，是否有效（存在且已开启）交由后端启动阶段判定。
    defaultShellId: settings.defaultShellId?.trim() ?? "",
    shells,
    commands,
    profiles,
  };
};

// 规范化收藏命令列表：过滤无效命令，去除多余空白，补充唯一标识与时间戳
export const normalizeFavoriteCommands = (items?: FavoriteCommand[]): FavoriteCommand[] => {
  if (!Array.isArray(items)) {
    return [];
  }
  return items
    .map((item) => ({
      id: item.id?.trim() || crypto.randomUUID(),
      command: item.command?.trim() ?? '',
      remark: item.remark?.trim() ?? '',
      createdAt: item.createdAt || nowIso(),
      updatedAt: item.updatedAt || nowIso(),
    }))
    .filter((item) => Boolean(item.command));
};
