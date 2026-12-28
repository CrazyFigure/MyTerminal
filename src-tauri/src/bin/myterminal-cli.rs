// 辅助模块放在 bin 目录外，避免 Tauri 将子目录识别为独立的可执行文件。
#[path = "../cli_input.rs"]
mod input;

use std::{
    collections::HashMap,
    env, fs,
    io::{self, BufRead, Read, Write},
    net::TcpStream,
    path::{Path, PathBuf},
};

use serde_json::{json, Value};

use myterminal::{
    agent_bridge::{discovery_is_healthy, AgentBridgeDiscovery},
    error::AppError,
    storage::StorageService,
};

/// latest 模式由应用生成的 MCP 配置显式开启：安装版与开发版并存时，后启动且健康的 Broker 优先。
const BRIDGE_SELECTION_ENV: &str = "MYTERMINAL_BRIDGE_SELECTION";

#[derive(Debug, Clone, Copy)]
enum McpFraming {
    JsonLine,
    ContentLength,
}

#[derive(Debug, Clone)]
struct BrokerClient {
    port: u16,
    token: String,
}

fn main() {
    let is_mcp_mode = env::args().nth(1).as_deref() == Some("mcp");
    let exit_code = match run_cli() {
        Ok(code) => code,
        Err(error) => {
            if is_mcp_mode {
                eprintln!("{}", error);
            } else {
                print_json(&json!({ "ok": false, "error": error.to_string() }));
            }
            1
        }
    };
    std::process::exit(exit_code);
}

fn run_cli() -> Result<i32, AppError> {
    let args = env::args().skip(1).collect::<Vec<_>>();
    if args.first().map(String::as_str) == Some("mcp") {
        run_mcp_stdio()?;
        return Ok(0);
    }
    // 资源说明和参数校验无需启动桌面端，输出紧凑 JSON。
    if args.first().is_some_and(|s| s == "app") {
        use myterminal::agent_bridge::app;
        let mut parts = args[1..].to_vec();
        if parts.is_empty() || matches!(parts[0].as_str(), "help" | "--help" | "-h") {
            println!("{}", app::HELP);
            return Ok(0);
        }
        // 密码只能由本地管道提供，拒绝命令行参数和会回显的交互输入。
        if matches!(parts.as_slice(), [resource, verb, ..] if resource == "connection" && verb == "import")
        {
            use std::io::IsTerminal;
            if parts != ["connection", "import", "--stdin"] || io::stdin().is_terminal() {
                return Err(AppError::Validation(
                    "pipe JSON to app connection import --stdin".into(),
                ));
            }
            let input = input::read_text(io::stdin(), 65536)
                .map_err(|_| AppError::Validation("expected UTF-8 input up to 64 KiB".into()))?;
            let raw = input.trim_start_matches('\u{feff}');
            app::validate_import(raw)?;
            let result = discover_cli()?.post("/app", &json!(["connection", "import", raw]))?;
            println!("{result}");
            return Ok(0);
        }
        if matches!(parts.get(1).map(String::as_str), Some("add" | "set"))
            && parts.last().is_some_and(|s| s == "--stdin")
        {
            parts.pop();
            parts.push(input::read_text(io::stdin(), 65536)?.trim_start_matches('\u{feff}').into());
        }
        let op = app::Operation::parse(&parts)?;
        let result = match op.schema() {
            Some(value) => value,
            None => discover_cli()?.post("/app", &json!(parts))?,
        };
        println!("{result}");
        return Ok(0);
    }
    if args.is_empty()
        || matches!(args[0].as_str(), "help" | "-h" | "--help")
        || args.get(1).is_some_and(|v| v == "--help")
    {
        println!("{}", input::HELP);
        return Ok(0);
    }

    let mut response = match args.as_slice() {
        [cmd] if cmd == "status" => discover_cli()?.get("/status")?,
        [cmd] if cmd == "connections" => discover_cli()?.get("/connections")?,
        [command, subcommand, ..] if command == "bridge" && subcommand == "status" => {
            discover_cli()?.get("/status")?
        }
        [command, subcommand, ..] if command == "connections" && subcommand == "list" => {
            discover_cli()?.get("/connections")?
        }
        [command, subcommand, rest @ ..] if command == "session" && subcommand == "open" => {
            // 会话打开既支持稳定连接 id，也支持用户自然语言常说的连接名称，最终都交给 Bridge 使用已保存凭据连接。
            let connection_id = option_value(rest, "--connection");
            let connection_name = option_value(rest, "--connection-name");
            // 两个参数至少提供一个，避免 CLI/MCP agent 把主机 IP 或会话 id 概念混用成空请求。
            if connection_id.is_none() && connection_name.is_none() {
                return Err(AppError::Validation(
                    "session open requires --connection <id> or --connection-name <name>".into(),
                ));
            }
            discover_cli()?.post(
                "/sessions/open",
                &json!({ "connectionId": connection_id, "connectionName": connection_name }),
            )?
        }
        [command, subcommand, rest @ ..] if command == "session" && subcommand == "close" => {
            let session_id = required_option(rest, "--session")?;
            discover_cli()?.post("/sessions/close", &json!({ "sessionId": session_id }))?
        }
        [command, rest @ ..] if command == "exec" => {
            let body = input::payload(rest, true)?;
            discover_cli()?.post("/exec", &body)?
        }
        [command, subcommand, rest @ ..] if command == "file" && subcommand == "list" => {
            let session_id = required_option(rest, "--session")?;
            let path = required_option(rest, "--path")?;
            discover_cli()?.post(
                "/files/list",
                &json!({ "sessionId": session_id, "path": path }),
            )?
        }
        [command, subcommand, rest @ ..] if command == "file" && subcommand == "read" => {
            let session_id = required_option(rest, "--session")?;
            let path = required_option(rest, "--path")?;
            discover_cli()?.post(
                "/files/read",
                &json!({ "sessionId": session_id, "path": path }),
            )?
        }
        [command, subcommand, rest @ ..] if command == "file" && subcommand == "write" => {
            let body = input::payload(rest, false)?;
            discover_cli()?.post("/files/write", &body)?
        }
        [command, subcommand, rest @ ..] if command == "file" && subcommand == "upload" => {
            let session_id = required_option(rest, "--session")?;
            let local_path = absolutize_local_path(&required_option(rest, "--local-path")?)?;
            let remote_dir = option_value(rest, "--remote-dir");
            let remote_path = option_value(rest, "--remote-path");
            discover_cli()?.post(
                "/files/upload",
                &json!({ "sessionId": session_id, "localPath": local_path, "remoteDir": remote_dir, "remotePath": remote_path }),
            )?
        }
        [command, subcommand, rest @ ..] if command == "file" && subcommand == "download" => {
            let session_id = required_option(rest, "--session")?;
            let path = required_option(rest, "--path")?;
            let local_dir = option_value(rest, "--local-dir")
                .map(|value| absolutize_local_path(&value))
                .transpose()?;
            let local_path = option_value(rest, "--local-path")
                .map(|value| absolutize_local_path(&value))
                .transpose()?;
            discover_cli()?.post(
                "/files/download",
                &json!({ "sessionId": session_id, "path": path, "localDir": local_dir, "localPath": local_path }),
            )?
        }
        [command, subcommand, rest @ ..] if command == "file" && subcommand == "delete" => {
            let session_id = required_option(rest, "--session")?;
            let path = required_option(rest, "--path")?;
            discover_cli()?.post(
                "/files/delete",
                &json!({ "sessionId": session_id, "path": path }),
            )?
        }
        [command, subcommand, rest @ ..] if command == "file" && subcommand == "rename" => {
            let session_id = required_option(rest, "--session")?;
            let path = required_option(rest, "--path")?;
            let new_path = required_option(rest, "--new-path")?;
            discover_cli()?.post(
                "/files/rename",
                &json!({ "sessionId": session_id, "path": path, "newPath": new_path }),
            )?
        }
        [command, subcommand, rest @ ..] if command == "file" && subcommand == "mkdir" => {
            let session_id = required_option(rest, "--session")?;
            let path = required_option(rest, "--path")?;
            discover_cli()?.post(
                "/files/mkdir",
                &json!({ "sessionId": session_id, "path": path }),
            )?
        }
        _ => {
            return Err(AppError::Validation(
                "usage: myterminal-cli bridge status --json | connections list --json | session open --connection <id>|--connection-name <name> | session close | exec | file ...".into(),
            ));
        }
    };

    // 状态输出可直接交给模型，避免泄露本地鉴权令牌。
    if let Some(fields) = response.as_object_mut() {
        fields.remove("token");
        // 大脚本已由调用方提供，避免把整份正文再次送入模型上下文。
        if fields
            .get("command")
            .and_then(Value::as_str)
            .is_some_and(|value| value.len() > 2048)
        {
            fields.remove("command");
        }
    }
    print_json(&response);
    Ok(if args[0] == "exec" {
        match response["status"].as_str() {
            Some("completed") if response["exitCode"].as_i64().unwrap_or(0) == 0 => 0,
            Some("timeout") => 3,
            _ => 2,
        }
    } else {
        0
    })
}

fn discover_cli() -> Result<BrokerClient, AppError> {
    // 独立 CLI 从任意工作目录启动，默认只信任用户级注册表。MCP 仍按原配置发现实例。
    if let Some(dir) = env::var_os("MYTERMINAL_DATA_DIR") {
        // 显式指定实例时，离线也不回退到其他工作目录下的服务。
        if !env::var(BRIDGE_SELECTION_ENV).is_ok_and(|s| s.trim().eq_ignore_ascii_case("latest")) {
            return BrokerClient::from_discovery(
                PathBuf::from(dir).join("agent-bridge-discovery.json"),
            );
        }
    }
    discover_latest_registered_broker().ok_or_else(bridge_offline)
}

fn bridge_offline() -> AppError {
    AppError::Validation("Start MyTerminal and enable CLI or MCP in its settings page.".into())
}

impl BrokerClient {
    fn discover() -> Result<Self, AppError> {
        // 多实例兼容模式先查全局注册表；后启动实例退出或崩溃后，健康探测会自然回退到旧实例。
        if env::var(BRIDGE_SELECTION_ENV)
            .is_ok_and(|value| value.trim().eq_ignore_ascii_case("latest"))
        {
            if let Some(client) = discover_latest_registered_broker() {
                return Ok(client);
            }
        }

        let discovery_path = find_discovery_path().ok_or_else(bridge_offline)?;
        Self::from_discovery(discovery_path)
    }

    fn from_discovery(discovery_path: PathBuf) -> Result<Self, AppError> {
        let raw = fs::read_to_string(discovery_path)?;
        let discovery: AgentBridgeDiscovery = serde_json::from_str(&raw)?;
        Ok(Self {
            port: discovery.port,
            token: discovery.token,
        })
    }

    fn get(&self, path: &str) -> Result<Value, AppError> {
        self.request("GET", path, None)
    }

    fn post(&self, path: &str, body: &Value) -> Result<Value, AppError> {
        self.request("POST", path, Some(body))
    }

    fn request(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value, AppError> {
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).map_err(|error| {
            AppError::Validation(format!("failed to connect MyTerminal AI Bridge: {error}"))
        })?;
        let body_text = body
            .map(serde_json::to_string)
            .transpose()?
            .unwrap_or_default();
        // 同一可执行文件有两种入口，旧版未带此头的 MCP 客户端仍可使用。
        let entry = if env::args().nth(1).as_deref() == Some("mcp") {
            "mcp"
        } else {
            "cli"
        };
        let request = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nX-MyTerminal-Client: {entry}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            self.port,
            self.token,
            body_text.as_bytes().len(),
            body_text
        );
        stream.write_all(request.as_bytes())?;
        // Broker 的 HTTP 状态正文统一使用 { ok, data/error } 信封；CLI 必须在这里拆包，
        // 否则 MCP 会把 { ok: false } 当作成功文本返回，agent 便会忽略真实错误并盲目重试。
        unwrap_broker_response(read_http_response(&mut stream)?)
    }
}

/// 从全局注册目录选择最后启动且仍能完成鉴权握手的 Broker；无健康项时继续走旧版固定目录发现。
fn discover_latest_registered_broker() -> Option<BrokerClient> {
    let registry_dir = StorageService::agent_bridge_registry_dir_path();
    discover_latest_registered_broker_in(&registry_dir)
}

/// 目录参数单独下沉，便于用隔离临时目录验证多实例排序与失效回退，不触碰用户真实注册表。
fn discover_latest_registered_broker_in(registry_dir: &Path) -> Option<BrokerClient> {
    let entries = fs::read_dir(registry_dir).ok()?;
    let mut discoveries = entries
        .flatten()
        .filter_map(|entry| read_registered_discovery(&entry.path()))
        .collect::<Vec<_>>();
    discoveries.sort_by(|left, right| right.started_at.cmp(&left.started_at));
    for discovery in discoveries {
        // 注册表候选必须通过带 token 的真实 /status 请求；只探测 TCP 端口会把端口复用误判为原 Broker。
        if !discovery_is_healthy(&discovery) {
            continue;
        }
        let client = BrokerClient {
            port: discovery.port,
            token: discovery.token,
        };
        return Some(client);
    }
    None
}

/// 注册目录使用 .tmp 原子发布；CLI 只读取最终 JSON，损坏或旧版本不完整记录直接忽略。
fn read_registered_discovery(path: &Path) -> Option<AgentBridgeDiscovery> {
    if path.extension().and_then(|value| value.to_str()) != Some("json") {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

/// 拆解 GUI Broker 的统一响应信封：成功时只向 CLI/MCP 暴露业务数据，失败时转成真正的工具错误。
/// `data` 缺失只兼容无需结果的成功响应；`ok` 缺失则视为协议损坏，避免静默吞掉服务端异常。
fn unwrap_broker_response(response: Value) -> Result<Value, AppError> {
    match response.get("ok").and_then(Value::as_bool) {
        Some(true) => Ok(response.get("data").cloned().unwrap_or_else(|| json!({}))),
        Some(false) => {
            let message = response
                .get("error")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .unwrap_or("MyTerminal AI Bridge returned an unknown error");
            Err(AppError::Validation(message.to_string()))
        }
        None => Err(AppError::Validation(
            "invalid MyTerminal AI Bridge response: missing ok flag".into(),
        )),
    }
}

fn find_discovery_path() -> Option<PathBuf> {
    // 外部 MCP 客户端可通过环境变量明确指定数据目录，适合安装后不从项目根目录启动的场景。
    if let Ok(data_dir) = env::var("MYTERMINAL_DATA_DIR") {
        let path = PathBuf::from(data_dir).join("agent-bridge-discovery.json");
        if path.exists() {
            return Some(path);
        }
    }

    // 默认沿当前目录和 CLI 可执行文件目录向上查找，兼容开发态 target/debug 与项目根目录分离。
    for base in discovery_search_roots() {
        for ancestor in base.ancestors() {
            let path = ancestor
                .join(".myterminal-data")
                .join("agent-bridge-discovery.json");
            if path.exists() {
                return Some(path);
            }
        }
    }

    None
}

fn discovery_search_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(current_dir) = env::current_dir() {
        roots.push(current_dir);
    }
    if let Ok(exe_path) = env::current_exe() {
        if let Some(parent) = exe_path.parent() {
            roots.push(parent.to_path_buf());
        }
    }
    roots
}

fn read_http_response(stream: &mut TcpStream) -> Result<Value, AppError> {
    let mut bytes = Vec::new();
    stream.read_to_end(&mut bytes)?;
    let header_end = bytes
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or_else(|| AppError::Validation("invalid broker response".into()))?;
    let body = String::from_utf8_lossy(&bytes[header_end + 4..]).into_owned();
    serde_json::from_str(&body).map_err(AppError::from)
}

fn print_json(value: &Value) {
    println!(
        "{}",
        serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".into())
    );
}

fn option_value(args: &[String], name: &str) -> Option<String> {
    args.windows(2)
        .find(|pair| pair[0] == name)
        .map(|pair| pair[1].clone())
}

fn required_option(args: &[String], name: &str) -> Result<String, AppError> {
    option_value(args, name).ok_or_else(|| AppError::Validation(format!("{name} is required")))
}

fn absolutize_local_path(path: &str) -> Result<String, AppError> {
    let raw = PathBuf::from(path.trim());
    let absolute = if raw.is_absolute() {
        raw
    } else {
        // MCP/CLI 传输路径按调用方当前目录解析，避免交给 GUI Bridge 后变成 MyTerminal 进程目录。
        env::current_dir()?.join(raw)
    };
    Ok(absolute.to_string_lossy().to_string())
}

fn normalize_transfer_local_paths(mut args: Value) -> Result<Value, AppError> {
    let Some(object) = args.as_object_mut() else {
        return Ok(args);
    };
    for key in ["localPath", "localDir"] {
        let Some(value) = object
            .get(key)
            .and_then(Value::as_str)
            .map(ToString::to_string)
        else {
            continue;
        };
        if value.trim().is_empty() {
            continue;
        }

        object.insert(
            key.to_string(),
            Value::String(absolutize_local_path(&value)?),
        );
    }
    if let Some(values) = object.get_mut("localPaths").and_then(Value::as_array_mut) {
        for value in values {
            let Some(path) = value.as_str().map(ToString::to_string) else {
                continue;
            };
            if path.trim().is_empty() {
                continue;
            }

            // MCP 批量上传同样按调用方当前目录解析相对路径，避免 Bridge 进程目录污染路径语义。
            *value = Value::String(absolutize_local_path(&path)?);
        }
    }
    Ok(args)
}

fn run_mcp_stdio() -> Result<(), AppError> {
    let stdin = io::stdin();
    let mut reader = io::BufReader::new(stdin.lock());
    loop {
        let Some((message, framing)) = read_mcp_message(&mut reader)? else {
            break;
        };
        trace_mcp_event("recv", &message);
        if let Some(response) = handle_mcp_message(message)? {
            trace_mcp_event("send", &response);
            write_mcp_message(&response, framing)?;
        }
    }
    Ok(())
}

fn trace_mcp_event(direction: &str, value: &Value) {
    let Ok(path) = env::var("MYTERMINAL_MCP_TRACE") else {
        return;
    };

    // Trace 只记录 MCP 方法和 id，不写参数正文，避免连接信息或命令内容进入诊断日志。
    let event = json!({
        "direction": direction,
        "id": value.get("id").cloned().unwrap_or(Value::Null),
        "method": value.get("method").and_then(Value::as_str),
    });
    if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{}", event);
    }
}

fn read_mcp_message(reader: &mut impl BufRead) -> Result<Option<(Value, McpFraming)>, AppError> {
    let mut headers = HashMap::new();
    let mut line = String::new();
    loop {
        line.clear();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            return Ok(None);
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            // 有些 shell 管道会在 JSON-RPC 消息后留下额外空行；头部尚未开始时要忽略，避免污染 MCP stdout。
            if headers.is_empty() {
                continue;
            }
            break;
        }
        if headers.is_empty() && trimmed.starts_with('{') {
            // MCP 标准 stdio 使用 NDJSON：每行一个完整 JSON-RPC 消息；Claude Code 采用这种分帧。
            let message = serde_json::from_str(trimmed)?;
            return Ok(Some((message, McpFraming::JsonLine)));
        }
        if let Some((key, value)) = trimmed.split_once(':') {
            headers.insert(key.to_ascii_lowercase(), value.trim().to_string());
        }
    }
    let content_length = headers
        .get("content-length")
        .and_then(|value| value.parse::<usize>().ok())
        .ok_or_else(|| AppError::Validation("missing MCP Content-Length".into()))?;
    let mut body = vec![0_u8; content_length];
    reader.read_exact(&mut body)?;
    Ok(Some((
        serde_json::from_slice(&body)?,
        McpFraming::ContentLength,
    )))
}

fn write_mcp_message(value: &Value, framing: McpFraming) -> Result<(), AppError> {
    let body = json_ascii_bytes(value)?;
    let mut stdout = io::stdout().lock();
    match framing {
        McpFraming::JsonLine => {
            // NDJSON 响应必须保持单行，serde_json 已将字符串内部换行转义为 \n。
            stdout.write_all(&body)?;
            stdout.write_all(b"\n")?;
        }
        McpFraming::ContentLength => {
            // 兼容少数使用 LSP 风格 Content-Length 的 MCP 客户端，按输入分帧方式回包。
            write!(stdout, "Content-Length: {}\r\n\r\n", body.len())?;
            stdout.write_all(&body)?;
        }
    }
    stdout.flush()?;
    Ok(())
}

fn json_ascii_bytes(value: &Value) -> Result<Vec<u8>, AppError> {
    // MCP 的 Content-Length 按字节计数；把非 ASCII 字符转成 \uXXXX 可以兼容按字符串长度切包的客户端实现。
    let text = serde_json::to_string(value)?;
    let mut escaped = String::with_capacity(text.len());
    for ch in text.chars() {
        if ch.is_ascii() {
            escaped.push(ch);
            continue;
        }

        let code = ch as u32;
        if code <= 0xffff {
            escaped.push_str(&format!("\\u{code:04x}"));
        } else {
            // 超出 BMP 的字符需要写成 UTF-16 代理对，保持 JSON 字符串可被标准解析器还原。
            let value = code - 0x1_0000;
            let high = 0xd800 + ((value >> 10) & 0x3ff);
            let low = 0xdc00 + (value & 0x3ff);
            escaped.push_str(&format!("\\u{high:04x}\\u{low:04x}"));
        }
    }
    Ok(escaped.into_bytes())
}

fn handle_mcp_message(message: Value) -> Result<Option<Value>, AppError> {
    let id = message.get("id").cloned();
    let method = message
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if id.is_none() {
        return Ok(None);
    }
    let id = id.unwrap();
    let response = match method {
        "initialize" => {
            // MCP 客户端会带上自己支持的协议版本；回显该版本可避免新版客户端把服务端判成旧协议。
            let protocol_version = message
                .pointer("/params/protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or("2024-11-05");
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": protocol_version,
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": { "name": "myterminal-ai-bridge", "version": env!("CARGO_PKG_VERSION") },
                    "instructions": mcp_instructions()
                }
            })
        }
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "tools": mcp_tools() }
        }),
        "resources/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "resources": [] }
        }),
        "prompts/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "prompts": [] }
        }),
        "ping" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {}
        }),
        "shutdown" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {}
        }),
        "tools/call" => {
            let params = message.get("params").cloned().unwrap_or_else(|| json!({}));
            call_mcp_tool(id, params)?
        }
        _ => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("unknown method {method}") }
        }),
    };
    Ok(Some(response))
}

/// 返回给 MCP 客户端的全局使用说明。远程工具允许直接使用连接 id/唯一名称，
/// 避免客户端按需加载工具时没有发现 open_session 就完全无法执行任务。
fn mcp_instructions() -> &'static str {
    "MyTerminal MCP 使用流程：1. 先调用 myterminal_list_connections 查找连接。2. 最简方式是把返回的 connections[].id 直接作为远程工具的 sessionId，Bridge 会自动建立逻辑会话；唯一的连接名称也可直接使用，但不要传 IP、主机名或用户名。3. 如需显式、可独立关闭的会话，可调用 myterminal_open_session，再复用返回的 id。4. MyTerminal 自动使用已保存的密码、密钥、跳板机和代理配置，不需要 agent 手动登录 SSH，也不要求用户先打开终端标签。5. 同一 sessionId 的命令按顺序执行；不同 sessionId 可以并发。6. 写小文件请直接用 myterminal_file_write，不要用 shell echo 拼接，除非用户明确要求执行命令。7. myterminal_run_command 默认在用户可见的终端标签里执行，用户会实时看到命令与输出；返回结果的 executionMode 字段标明本次是 terminal（可见）还是 exec（后台回退），fallbackReason 说明回退原因，请如实转述而不要臆断。"
}

/// 所有远程工具共用的连接选择说明；保留 sessionId 字段兼容既有客户端，
/// 同时允许直接传 list_connections 返回的连接 id/唯一名称，降低多工具编排失败率。
fn mcp_session_selector_description() -> &'static str {
    "推荐直接传 myterminal_list_connections 返回的 connections[].id；也可传唯一连接名称，或 myterminal_open_session 返回的 session.id。不能传 IP、主机名或用户名。"
}

fn mcp_tools() -> Value {
    json!([
        tool_schema(
            "myterminal_list_connections",
            "第一步调用：列出 MyTerminal 中保存的 SSH 连接和分组。返回的每个连接都有 id、name、host、username；后续打开会话请优先使用 id，也可以用唯一的 name。",
            json!({ "type": "object", "properties": {} })
        ),
        tool_schema(
            "myterminal_open_session",
            "可选：打开一个独立的 AI Bridge 逻辑会话并返回 session.id。远程工具也可把 list_connections 返回的连接 id/唯一名称直接作为 sessionId，因此简单任务无需先调用本工具。MyTerminal 会自动使用保存的密码、密钥、跳板机和代理配置。",
            json!({
                "type": "object",
                "anyOf": [
                    { "required": ["connectionId"] },
                    { "required": ["connectionName"] }
                ],
                "properties": {
                    "connectionId": { "type": "string", "description": "MyTerminal 连接 id，来自 myterminal_list_connections 返回的 connections[].id。推荐使用，名称重复时必须使用它。" },
                    "connectionName": { "type": "string", "description": "MyTerminal 连接名称，例如用户说“打开 28开发”时可传“28开发”。如果名称重复，工具会要求改用 connectionId。" }
                }
            })
        ),
        tool_schema(
            "myterminal_close_session",
            "关闭一个 AI Bridge 会话。",
            json!({ "type": "object", "required": ["sessionId"], "properties": { "sessionId": { "type": "string", "description": "必须是 myterminal_open_session 返回的 session.id，不是 IP、连接名或连接 id。" } } })
        ),
        tool_schema(
            "myterminal_run_command",
            "通过 MyTerminal 保存的 SSH 连接在远端执行命令，默认需要 GUI 审批。先 list_connections 后可把连接 id 直接作为 sessionId，不要求先打开终端或调用 open_session。同一 sessionId 的命令按顺序执行；创建/写入小文件时优先用 myterminal_file_write。命令默认在用户可见的终端标签里执行（没有可用标签时自动新开一个），用户能实时看到过程；当远端 Shell 不支持命令边界协议、终端正运行全屏程序或被用户占用时会自动回退后台通道。返回结果中的 executionMode 为 terminal 或 exec，fallbackReason 说明回退原因——请如实向用户转述，不要声称命令一定可见。",
            json!({ "type": "object", "required": ["sessionId", "command"], "properties": { "sessionId": { "type": "string", "description": mcp_session_selector_description() }, "command": { "type": "string" }, "cwd": { "type": "string" }, "timeoutSec": { "type": "number" } } })
        ),
        tool_schema(
            "myterminal_file_list",
            "通过 MyTerminal 保存的 SSH 连接列出远端目录；连接 id 可直接作为 sessionId，不要求先打开终端或调用 open_session。",
            json!({ "type": "object", "required": ["sessionId", "path"], "properties": { "sessionId": { "type": "string", "description": mcp_session_selector_description() }, "path": { "type": "string" } } })
        ),
        tool_schema(
            "myterminal_file_read",
            "读取远端文件，UTF-8 返回 content，二进制返回 contentBase64。",
            json!({ "type": "object", "required": ["sessionId", "path"], "properties": { "sessionId": { "type": "string", "description": mcp_session_selector_description() }, "path": { "type": "string" } } })
        ),
        tool_schema(
            "myterminal_file_write",
            "写入远端小文件内容，默认需要 GUI 审批。用户要求“新增 hello.txt”这类任务应直接调用本工具，不需要先执行 echo 命令。不要用它上传本地大文件或文件夹；本地文件/文件夹请使用 myterminal_file_upload 的 localPath/localPaths。",
            json!({ "type": "object", "required": ["sessionId", "path"], "properties": { "sessionId": { "type": "string", "description": mcp_session_selector_description() }, "path": { "type": "string" }, "content": { "type": "string" }, "contentBase64": { "type": "string" } } })
        ),
        tool_schema(
            "myterminal_file_upload",
            "上传本地文件或文件夹到远端，支持单个 localPath 或多个 localPaths，默认需要 GUI 审批。Bridge 会用 MyTerminal 已保存的 SSH 凭据通过 SFTP 传输，不需要 agent 自己执行 scp，也不要把文件内容转成 base64。remotePath 仅用于单个源路径；批量上传请使用 remoteDir。",
            json!({
                "type": "object",
                "required": ["sessionId"],
                "anyOf": [
                    { "required": ["localPath"] },
                    { "required": ["localPaths"] }
                ],
                "properties": {
                    "sessionId": { "type": "string", "description": mcp_session_selector_description() },
                    "localPath": { "type": "string", "description": "单个本地文件或文件夹路径。" },
                    "localPaths": { "type": "array", "items": { "type": "string" }, "description": "多个本地文件或文件夹路径。" },
                    "remoteDir": { "type": "string", "description": "远端目标目录；未提供时使用会话 cwd。" },
                    "remotePath": { "type": "string", "description": "单个源路径的完整远端目标路径。" }
                }
            })
        ),
        tool_schema(
            "myterminal_file_download",
            "下载远端文件或文件夹到本地，支持单个 path 或多个 paths，默认需要 GUI 审批。localPath 仅用于单个远端路径；批量下载请使用 localDir，未提供时使用 MyTerminal 下载目录。",
            json!({
                "type": "object",
                "required": ["sessionId"],
                "anyOf": [
                    { "required": ["path"] },
                    { "required": ["paths"] }
                ],
                "properties": {
                    "sessionId": { "type": "string", "description": mcp_session_selector_description() },
                    "path": { "type": "string", "description": "单个远端文件或文件夹路径。" },
                    "paths": { "type": "array", "items": { "type": "string" }, "description": "多个远端文件或文件夹路径。" },
                    "localDir": { "type": "string", "description": "本地目标目录。" },
                    "localPath": { "type": "string", "description": "单个远端路径的完整本地目标路径。" }
                }
            })
        ),
        tool_schema(
            "myterminal_file_delete",
            "递归删除远端文件或文件夹，默认需要 GUI 审批。",
            json!({ "type": "object", "required": ["sessionId", "path"], "properties": { "sessionId": { "type": "string", "description": mcp_session_selector_description() }, "path": { "type": "string" } } })
        ),
        tool_schema(
            "myterminal_file_rename",
            "重命名或移动远端路径，默认需要 GUI 审批。",
            json!({ "type": "object", "required": ["sessionId", "path", "newPath"], "properties": { "sessionId": { "type": "string", "description": mcp_session_selector_description() }, "path": { "type": "string" }, "newPath": { "type": "string" } } })
        ),
        tool_schema(
            "myterminal_file_mkdir",
            "创建远端目录，默认需要 GUI 审批。",
            json!({ "type": "object", "required": ["sessionId", "path"], "properties": { "sessionId": { "type": "string", "description": mcp_session_selector_description() }, "path": { "type": "string" } } })
        )
    ])
}

fn tool_schema(name: &str, description: &str, input_schema: Value) -> Value {
    json!({ "name": name, "description": description, "inputSchema": input_schema })
}

fn call_mcp_tool(id: Value, params: Value) -> Result<Value, AppError> {
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Validation("tool name is required".into()))?;
    let args = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let client = match BrokerClient::discover() {
        Ok(client) => client,
        Err(error) => return Ok(mcp_tool_error(id, error.to_string())),
    };
    let result = match name {
        "myterminal_list_connections" => client.get("/connections"),
        "myterminal_open_session" => client.post("/sessions/open", &args),
        "myterminal_close_session" => client.post("/sessions/close", &args),
        "myterminal_run_command" => client.post("/exec", &args),
        "myterminal_file_list" => client.post("/files/list", &args),
        "myterminal_file_read" => client.post("/files/read", &args),
        "myterminal_file_write" => client.post("/files/write", &args),
        "myterminal_file_upload" => {
            client.post("/files/upload", &normalize_transfer_local_paths(args)?)
        }
        "myterminal_file_download" => {
            client.post("/files/download", &normalize_transfer_local_paths(args)?)
        }
        "myterminal_file_delete" => client.post("/files/delete", &args),
        "myterminal_file_rename" => client.post("/files/rename", &args),
        "myterminal_file_mkdir" => client.post("/files/mkdir", &args),
        _ => Err(AppError::Validation(format!("unknown tool {name}"))),
    };
    match result {
        Ok(value) => Ok(mcp_tool_success(id, value)),
        Err(error) => Ok(mcp_tool_error(id, error.to_string())),
    }
}

fn mcp_tool_success(id: Value, value: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "content": [{ "type": "text", "text": serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".into()) }]
        }
    })
}

fn mcp_tool_error(id: Value, message: String) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "isError": true,
            "content": [{ "type": "text", "text": message }]
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use myterminal::{crypto::CryptoService, models::AppSettings, storage::StorageService};

    /// 启动只响应一次 /status 的本地假 Broker，验证 discovery 健康探测无需初始化真实应用状态。
    fn spawn_status_broker() -> (u16, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0_u8; 1024];
            let _ = stream.read(&mut request).unwrap();
            let body = r#"{"ok":true,"data":{}}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(response.as_bytes()).unwrap();
        });
        (port, handle)
    }

    #[test]
    fn broker_success_response_unwraps_business_data() {
        let response = unwrap_broker_response(json!({
            "ok": true,
            "data": { "id": "session-1" }
        }))
        .unwrap();
        assert_eq!(response, json!({ "id": "session-1" }));
    }

    #[test]
    fn broker_error_response_becomes_real_tool_error() {
        let error = unwrap_broker_response(json!({
            "ok": false,
            "error": "not found: agent session connection-1 not found"
        }))
        .unwrap_err();
        assert!(error
            .to_string()
            .contains("agent session connection-1 not found"));
    }

    #[test]
    fn legacy_discovery_without_instance_metadata_still_loads() {
        // 旧版 discovery 只有端口、token 和时间；新增多实例字段必须默认补空，保证平滑升级。
        let discovery: AgentBridgeDiscovery = serde_json::from_value(json!({
            "port": 43123,
            "token": "legacy-token",
            "startedAt": "2026-08-06T10:00:00Z"
        }))
        .unwrap();
        assert_eq!(discovery.port, 43123);
        assert!(discovery.instance_id.is_empty());
        assert!(discovery.data_dir.is_empty());
    }

    #[test]
    fn latest_registry_falls_back_when_newer_broker_is_dead() {
        // 使用唯一临时目录，避免测试创建或清理用户实际的全局 Broker 注册文件。
        let test_dir = env::temp_dir().join(format!(
            "myterminal-cli-registry-test-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&test_dir).unwrap();
        let (healthy_port, healthy_server) = spawn_status_broker();
        let dead_listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let dead_port = dead_listener.local_addr().unwrap().port();
        drop(dead_listener);

        // 新记录故意指向已关闭端口；选择器必须继续探测旧记录并回退，而不是仅按时间盲选。
        let older = AgentBridgeDiscovery {
            port: healthy_port,
            token: "older-token".into(),
            started_at: "2026-08-06T10:00:00Z".into(),
            instance_id: "older".into(),
            data_dir: "older-data".into(),
        };
        let newer = AgentBridgeDiscovery {
            port: dead_port,
            token: "newer-token".into(),
            started_at: "2026-08-06T11:00:00Z".into(),
            instance_id: "newer".into(),
            data_dir: "newer-data".into(),
        };
        fs::write(
            test_dir.join("older.json"),
            serde_json::to_string(&older).unwrap(),
        )
        .unwrap();
        fs::write(
            test_dir.join("newer.json"),
            serde_json::to_string(&newer).unwrap(),
        )
        .unwrap();

        let selected = discover_latest_registered_broker_in(&test_dir).unwrap();
        assert_eq!(selected.port, healthy_port);
        healthy_server.join().unwrap();
        fs::remove_dir_all(test_dir).unwrap();
    }

    #[test]
    fn old_settings_preserve_mcp_and_enable_cli() {
        for enabled in [false, true] {
            let old: myterminal::models::AgentBridgeSettings =
                serde_json::from_value(json!({"enabled": enabled})).unwrap();
            assert_eq!(old.enabled, enabled);
            assert!(old.cli_enabled);
            assert!(!old.cli_config_auto_execute);
        }
    }

    #[test]
    fn saved_bridge_policy_survives_settings_reload() {
        // 使用唯一临时数据目录验证真实存储链路，避免读写开发机现有的连接、密钥和 MCP 配置。
        let test_dir = env::temp_dir().join(format!(
            "myterminal-cli-settings-test-{}",
            uuid::Uuid::new_v4()
        ));
        let storage = StorageService::new(test_dir.clone()).unwrap();
        let crypto = CryptoService::new(storage.key_path()).unwrap();
        let mut settings = AppSettings::default();
        assert!(settings.agent_bridge.cli_enabled);
        assert!(!settings.agent_bridge.cli_config_auto_execute);
        settings.agent_bridge.cli_config_auto_execute = true;
        settings.agent_bridge.cli_enabled = false;
        settings.agent_bridge.enabled = true;
        settings.agent_bridge.auto_execute = true;
        storage.save_settings(&settings, &crypto).unwrap();

        let loaded = storage.load_settings(&crypto).unwrap();
        assert!(loaded.agent_bridge.enabled);
        assert!(!loaded.agent_bridge.cli_enabled);
        assert!(loaded.agent_bridge.cli_config_auto_execute);
        assert!(loaded.agent_bridge.auto_execute);

        // 测试仅删除由本用例创建且带固定前缀的临时目录，不触碰用户数据目录。
        assert!(test_dir
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("myterminal-cli-settings-test-")));
        fs::remove_dir_all(test_dir).unwrap();
    }
}
