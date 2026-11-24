use std::{fs::OpenOptions, io::Read, os::unix::fs::OpenOptionsExt};

pub(crate) const MAX_BYTES: usize = 256 * 1024;

pub(crate) fn read_hosts() -> Result<String, String> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open("/private/etc/hosts")
        .map_err(|error| format!("无法读取系统 hosts。{error}"))?;
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.len() > MAX_BYTES as u64 {
        return Err("系统 hosts 文件类型或大小超出支持范围。".into());
    }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("无法读取系统 hosts。{error}"))?;
    if bytes.len() > MAX_BYTES {
        return Err("系统 hosts 文件大小超出支持范围。".into());
    }
    String::from_utf8(bytes).map_err(|_| "系统 hosts 文件不是 UTF-8 文本。".into())
}
