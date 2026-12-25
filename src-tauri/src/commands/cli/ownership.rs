//! 安装凭据只写入由 MyTerminal 新建的文件，复制到剪贴板的模板不含凭据。
use super::SkillAction;
use crate::{crypto::CryptoService, error::AppError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, Write},
    path::Path,
};

#[cfg(windows)]
use std::os::windows::{
    fs::{MetadataExt, OpenOptionsExt},
    io::AsRawHandle,
};
#[cfg(windows)]
use windows::Win32::{
    Foundation::HANDLE,
    Storage::FileSystem::{
        FileDispositionInfo, GetFileInformationByHandle, SetFileInformationByHandle,
        BY_HANDLE_FILE_INFORMATION, DELETE, FILE_DISPOSITION_INFO, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_GENERIC_READ,
    },
};

const MARKER: &str = "\n<!-- myterminal-skill-v1 ";
const LIMIT: u64 = 128 * 1024;

/// 本机密钥保护安装记录，正文升级后仍可验证原版。只记录实际新建的目录。
#[derive(Serialize, Deserialize)]
struct Receipt {
    digest: String,
    directories: Vec<Option<String>>,
}

fn refused() -> AppError {
    AppError::Validation("Skill ownership or content changed. No files removed.".into())
}

/// 不跟随符号链接、Windows 目录联接或其他重解析点。
pub(super) fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(unix)]
    {
        meta.is_symlink()
    }
}

/// 目录清理时再次辨认目录，用户替换过的同名目录即使为空也保留。
pub(super) fn directory_id(path: &Path) -> io::Result<String> {
    let meta = fs::symlink_metadata(path)?;
    if linked(&meta) || !meta.is_dir() {
        return Err(io::Error::other("Expected a regular Skill directory"));
    }
    #[cfg(windows)]
    {
        Ok(meta.creation_time().to_string())
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(format!("{}:{}", meta.dev(), meta.ino()))
    }
}

/// 使用打开文件的身份而非文件名。拒绝硬链接，防止多个入口指向同一文件。
pub(super) fn identity(file: &File) -> Result<String, AppError> {
    let meta = file.metadata()?;
    if !meta.is_file() || linked(&meta) {
        return Err(refused());
    }
    #[cfg(windows)]
    {
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // 句柄由 file 持有，调用期间保持有效。
        unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
            .map_err(|_| refused())?;
        if info.nNumberOfLinks != 1 {
            return Err(refused());
        }
        Ok(format!(
            "{}:{}:{}:{}",
            info.dwVolumeSerialNumber,
            info.nFileIndexHigh,
            info.nFileIndexLow,
            meta.creation_time()
        ))
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return Err(refused());
        }
        Ok(format!("{}:{}", meta.dev(), meta.ino()))
    }
}

fn digest(path: &Path, file: &File, content: &str) -> Result<String, AppError> {
    let mut hash = Sha256::new();
    hash.update(b"myterminal-skill-v1\0");
    hash.update(path.as_os_str().as_encoded_bytes());
    hash.update([0]);
    hash.update(identity(file)?);
    hash.update([0]);
    hash.update(content.as_bytes());
    Ok(super::scoped_digest(format!("{:x}", hash.finalize())))
}

/// 安装时只创建不存在的目录与文件，绝不接管既有文件。
pub(super) fn install(
    path: &Path,
    depth: usize,
    content: &str,
    crypto: &CryptoService,
) -> Result<(), AppError> {
    let mut directories = Vec::new();
    for dir in path
        .ancestors()
        .skip(1)
        .take(depth)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
    {
        let created = match fs::create_dir(dir) {
            Ok(()) => true,
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => false,
            Err(e) => return Err(e.into()),
        };
        let id = directory_id(dir)?;
        directories.push(created.then_some(id));
    }
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    let receipt = Receipt {
        digest: digest(path, &file, content)?,
        directories,
    };
    let token = crypto.encrypt_local(&serde_json::to_string(&receipt)?)?;
    write!(file, "{content}{MARKER}{token} -->\n")?;
    Ok(())
}

/// 查询、更新和卸载复用校验。返回正文是否与当前模板一致。用户确认后重新打开目标，不信任前端先前展示的安装状态。
pub(super) fn verify(
    path: &Path,
    depth: usize,
    crypto: &CryptoService,
    content: &str,
    action: SkillAction,
) -> Result<Option<bool>, AppError> {
    let remove = matches!(action, SkillAction::Uninstall);
    let update = matches!(action, SkillAction::Update);
    for dir in path.ancestors().skip(1).take(depth) {
        directory_id(dir)?;
    }
    let meta = fs::symlink_metadata(path)?;
    if linked(&meta) || !meta.is_file() || meta.len() > LIMIT {
        return Ok(None);
    }
    let mut options = OpenOptions::new();
    options.read(true).write(update);
    #[cfg(windows)]
    {
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0);
        if update {
            options.share_mode(0);
        }
        if remove {
            options
                .access_mode(FILE_GENERIC_READ.0 | DELETE.0)
                .share_mode(0);
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let mut file = options.open(path)?;
    let mut bytes = Vec::new();
    (&file).take(LIMIT + 1).read_to_end(&mut bytes)?;
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return Ok(None);
    };
    let Some((body, token)) = text
        .strip_suffix(" -->\n")
        .and_then(|s| s.rsplit_once(MARKER))
    else {
        return Ok(None);
    };
    let Some(receipt) = crypto
        .decrypt_local(token)
        .ok()
        .and_then(|s| serde_json::from_str::<Receipt>(&s).ok())
    else {
        return Ok(None);
    };
    // 兼容旧版 tauri dev 默认输出目录，不把正式版的 Skill 识别成开发版安装。
    let legacy_dev = body.split('`').skip(1).step_by(2).any(|value| {
        let path = Path::new(value);
        path.file_name()
            .is_some_and(|name| name == "myterminal-cli" || name == "myterminal-cli.exe")
            && path
                .parent()
                .is_some_and(|dir| dir.ends_with("target/debug"))
    });
    if receipt.directories.len() != depth
        || !super::matches_digest(&receipt.digest, &digest(path, &file, body)?, legacy_dev)
    {
        return Ok(None);
    }
    // 在已校验的同一文件句柄上更新，保留目录归属记录。失败时尝试恢复原文。
    if update && body != content {
        let next = Receipt {
            digest: digest(path, &file, content)?,
            directories: receipt.directories,
        };
        let token = crypto.encrypt_local(&serde_json::to_string(&next)?)?;
        let next = format!("{content}{MARKER}{token} -->\n");
        let mut replace = |data: &[u8]| -> io::Result<()> {
            file.rewind()?;
            file.write_all(data)?;
            file.set_len(data.len() as u64)?;
            file.sync_all()
        };
        if let Err(error) = replace(next.as_bytes()) {
            replace(&bytes)?;
            return Err(error.into());
        }
        return Ok(Some(true));
    }
    if remove {
        remove_verified(path, &file)?;
        drop(file);
        // 仅尝试移除本次安装创建的空目录，遇到其他文件或目录身份变化立即停止。
        for (dir, expected) in path
            .ancestors()
            .skip(1)
            .zip(receipt.directories.iter().rev())
        {
            if expected.is_none()
                || directory_id(dir).ok().as_ref() != expected.as_ref()
                || fs::remove_dir(dir).is_err()
            {
                break;
            }
        }
    }
    Ok(Some(body == content))
}

#[cfg(windows)]
fn remove_verified(_path: &Path, file: &File) -> Result<(), AppError> {
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    // 直接标记刚刚校验且独占打开的文件，在句柄关闭时删除，避免按路径误删替换文件。
    unsafe {
        SetFileInformationByHandle(
            HANDLE(file.as_raw_handle()),
            FileDispositionInfo,
            std::ptr::from_ref(&info).cast(),
            std::mem::size_of_val(&info) as u32,
        )
    }
    .map_err(|e| io::Error::other(e.to_string()))?;
    Ok(())
}

#[cfg(unix)]
fn remove_verified(path: &Path, file: &File) -> Result<(), AppError> {
    use std::os::unix::fs::MetadataExt;
    let current = fs::symlink_metadata(path)?;
    let checked = file.metadata()?;
    if current.dev() != checked.dev() || current.ino() != checked.ino() || current.nlink() != 1 {
        return Err(refused());
    }
    fs::remove_file(path)?;
    Ok(())
}
