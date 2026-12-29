//! 将本地参数与远端正文严格分离，避免正文里的选项被当作连接、目录或超时参数。
use myterminal::error::AppError;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs::File,
    io::{self, Read},
};

pub const HELP: &str = r#"myterminal-cli (JSON output)
  status | bridge status
  app --help  (desktop configuration)
  connections [list]
  session open --connection ID | --connection-name NAME
  session close --session SESSION_ID
  exec --session TARGET [--cwd DIR] [--timeout 1..3600] (--file SCRIPT | --stdin | -- "short command")
  file list|read|mkdir|delete --session TARGET --path REMOTE
  file write --session TARGET --path REMOTE (--file TEXT | --stdin | --content TEXT)
  file rename --session TARGET --path REMOTE --new-path REMOTE
  file upload --session TARGET --local-path LOCAL (--remote-path REMOTE | --remote-dir DIR)
  file download --session TARGET --path REMOTE (--local-path LOCAL | --local-dir DIR)
  mcp --stdio

TARGET = connection ID, unique connection name or open session ID.
Run MyTerminal with the shared CLI / MCP bridge enabled. Use UTF-8 --file for
quotes, variables or multiline scripts (max 96 KiB). Larger scripts: file upload.
SFTP notices appear above the SSH prompt when idle. Check the JSON result for
transfer status; a busy terminal may display notices later.
Exit: 0 success, 1 local/bridge error, 2 remote failure, 3 timeout. See exitCode."#;

// SSH exec 将脚本作为单个参数传递，给远程 shell 的参数长度限制预留空间。
const MAX_SCRIPT: usize = 96 * 1024;
const MAX_TEXT: usize = 4 * 1024 * 1024;

fn invalid(reason: &str) -> AppError {
    AppError::Validation(reason.into())
}

/// 限制标准输入和文件读取，超限时整次拒绝，绝不执行截断的脚本。
pub fn read_text(reader: impl Read, limit: usize) -> Result<String, AppError> {
    let mut bytes = Vec::new();
    reader.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(invalid(&format!(
            "input exceeds {limit} bytes; use file upload"
        )));
    }
    String::from_utf8(bytes).map_err(|_| invalid("input must be UTF-8"))
}

/// exec 和 file write 共享输入渠道；写文件保留 BOM 与换行，脚本按 Unix 换行执行。
pub fn payload(args: &[String], script: bool) -> Result<Value, AppError> {
    let mut options = HashMap::new();
    let mut args = args.iter().map(String::as_str);
    let mut inline = None;
    while let Some(key) = args.next() {
        if script && key == "--" {
            inline = Some(args.collect::<Vec<_>>().join(" "));
            break;
        }
        let value = if matches!(key, "--stdin" | "--json") {
            ""
        } else {
            let valid = matches!(key, "--file" | "--session")
                || if script {
                    matches!(key, "--cwd" | "--timeout")
                } else {
                    matches!(key, "--path" | "--content")
                };
            if !valid {
                return Err(invalid(&format!("unexpected {key}; see --help")));
            }
            args.next()
                .filter(|v| !v.starts_with("--") && (key == "--content" || !v.trim().is_empty()))
                .ok_or_else(|| invalid(&format!("missing value for {key}")))?
        };
        if options.insert(key, value).is_some() {
            return Err(invalid(&format!("duplicate {key}")));
        }
    }
    let session = options
        .get("--session")
        .ok_or_else(|| invalid("--session is required"))?;
    if !script && !options.contains_key("--path") {
        return Err(invalid("--path is required"));
    }
    let timeout = options
        .get("--timeout")
        .map(|v| {
            v.parse::<u64>()
                .ok()
                .filter(|s| (1..=3600).contains(s))
                .ok_or_else(|| invalid("--timeout must be 1..3600"))
        })
        .transpose()?;
    let limit = if script { MAX_SCRIPT } else { MAX_TEXT };
    let script_input = inline.is_none();
    let text = match (
        options.get("--file"),
        options.contains_key("--stdin"),
        inline,
        options.get("--content"),
    ) {
        (Some(path), false, None, None) => read_text(File::open(path)?, limit)?,
        (None, true, None, None) => read_text(io::stdin().lock(), limit)?,
        (None, false, Some(command), None) => command,
        (None, false, None, Some(value)) => value.to_string(),
        _ => {
            return Err(invalid(if script {
                "choose exactly one of --file, --stdin, -- COMMAND"
            } else {
                "choose exactly one of --file, --stdin, --content"
            }))
        }
    };
    if !script {
        return Ok(json!({"sessionId":session,"path":options["--path"],"content":text}));
    }
    let command = text
        .strip_prefix('\u{feff}')
        .unwrap_or(&text)
        .replace("\r\n", "\n");
    if command.trim().is_empty() || command.contains('\0') || command.len() > limit {
        return Err(invalid(
            "expected a non-empty script without NUL, up to 96 KiB",
        ));
    }
    Ok(
        json!({"sessionId":session,"command":command,"cwd":options.get("--cwd"),"timeoutSec":timeout,"scriptInput":script_input}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str], script: bool) -> Result<Value, AppError> {
        payload(
            &args.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            script,
        )
    }

    #[test]
    fn long_utf8_file_preserves_shell_syntax_and_write_bytes() {
        let file = std::env::temp_dir().join(format!("脚本 {}.txt", uuid::Uuid::new_v4()));
        let text = format!(
            "\u{feff}cat <<'EOF'\r\n{}\r\nEOF\r\n",
            r#"中文 "$HOME" 'a b' C:\dir | $() "#.repeat(1500)
        );
        std::fs::write(&file, &text).unwrap();
        let path = file.to_str().unwrap();
        let exec = parse(&["--session", "id", "--file", path], true).unwrap();
        let write = parse(
            &["--session", "id", "--path", "remote", "--file", path],
            false,
        )
        .unwrap();
        std::fs::remove_file(file).unwrap();
        assert_eq!(exec["scriptInput"], true);
        assert_eq!(
            exec["command"],
            text.trim_start_matches('\u{feff}').replace("\r\n", "\n")
        );
        assert_eq!(write["content"], text);
    }

    #[test]
    fn remote_flags_never_override_local_options() {
        let data = parse(
            &[
                "--session",
                "主机",
                "--",
                "tool",
                "--cwd",
                "/tmp",
                "--timeout",
                "1",
                "--stdin",
            ],
            true,
        )
        .unwrap();
        assert_eq!(data["command"], "tool --cwd /tmp --timeout 1 --stdin");
        assert_eq!(data["cwd"], Value::Null);
        assert_eq!(data["timeoutSec"], Value::Null);
    }

    #[test]
    fn invalid_sources_fail_before_reading_stdin() {
        for rest in [
            vec!["--stdin", "--", "ls"],
            vec!["--file", "--stdin"],
            vec!["--stdin", "--stdin"],
            vec!["--timeout", "0", "--stdin"],
            vec!["--", "  "],
            vec!["--", "a\0b"],
        ] {
            assert!(parse(&[&["--session", "x"][..], &rest].concat(), true).is_err());
        }
        assert!(parse(&["--session", "x", "--path", "a"], false).is_err());
        assert!(read_text(&b"abcd"[..], 3).is_err());
        assert!(read_text(&[255][..], 3).is_err());
    }
}
