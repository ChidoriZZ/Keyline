use std::{
    io::Write,
    path::Path,
    sync::atomic::{AtomicU8, Ordering},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use tauri::{
    http::HeaderMap,
    ipc::{InvokeBody, Request},
    AppHandle, Manager, State, WebviewWindow,
};
use tauri_plugin_dialog::DialogExt;

use super::{check_tool_capability, extension_job, friendly, ToolCapability};

const MAX_EXPORT_BYTES: usize = 96 * 1024 * 1024;
const MAX_NAME_HEADER_LENGTH: usize = 1024;
const MAX_NAME_BYTES: usize = 240;
const WRITE_ERROR: &str = "无法写入所选文件。";

#[derive(Default)]
pub(crate) struct FileSaveState(AtomicU8);

pub(crate) fn window_slot(label: &str) -> Option<u8> {
    match label {
        "launcher" => Some(1),
        "context" => Some(2),
        _ => None,
    }
}

impl FileSaveState {
    pub(crate) fn begin(&self, slot: u8) -> Result<SaveDialog<'_>, String> {
        self.0
            .compare_exchange(0, slot, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| "已有文件正在保存。")?;
        Ok(SaveDialog(&self.0))
    }
}

pub(crate) struct SaveDialog<'a>(&'a AtomicU8);

impl Drop for SaveDialog<'_> {
    fn drop(&mut self) {
        self.0.store(0, Ordering::Release);
    }
}

pub(crate) fn has_open_dialog(app: &AppHandle, label: &str) -> bool {
    window_slot(label)
        .is_some_and(|slot| app.state::<FileSaveState>().0.load(Ordering::Acquire) == slot)
}

fn suggested_name(headers: &HeaderMap) -> Result<String, String> {
    let name = headers
        .get("keyline-suggested-name")
        .filter(|value| value.len() <= MAX_NAME_HEADER_LENGTH)
        .ok_or("建议文件名无效。")?;
    let bytes = STANDARD.decode(name).map_err(|_| "建议文件名编码无效。")?;
    let decoded = std::str::from_utf8(&bytes).map_err(|_| "建议文件名编码无效。")?;
    Ok(sanitize_name(decoded))
}

pub(crate) fn sanitize_name(input: &str) -> String {
    let sanitized: String = input
        .chars()
        .map(|ch| match ch {
            '/'
            | '\\'
            | ':'
            | '<'
            | '>'
            | '"'
            | '|'
            | '?'
            | '*'
            | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}' => '_',
            ch if ch.is_control() => '_',
            ch => ch,
        })
        .collect();
    let name = sanitized.trim_matches(['.', ' ']);
    if name.is_empty() {
        return "导出文件".into();
    }
    let stem = name.split('.').next().unwrap_or_default().trim_end();
    let stem = stem.to_ascii_uppercase();
    let reserved = matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|suffix| {
            matches!(suffix.as_bytes(), [b'0'..=b'9']) || matches!(suffix, "¹" | "²" | "³")
        });
    let prefix = if reserved { "_" } else { "" };
    let budget = MAX_NAME_BYTES - prefix.len();
    if name.len() <= budget {
        return format!("{prefix}{name}");
    }
    let (stem, suffix) = name
        .rsplit_once('.')
        .filter(|(_, extension)| extension.len() <= 32)
        .map_or((name, ""), |(stem, _)| (stem, &name[stem.len()..]));
    let mut end = budget - suffix.len();
    while !stem.is_char_boundary(end) {
        end -= 1;
    }
    format!(
        "{prefix}{}{suffix}",
        stem[..end].trim_end_matches(['.', ' '])
    )
}

pub(crate) fn write_export(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or(WRITE_ERROR)?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(|_| WRITE_ERROR)?;
    temporary.write_all(bytes).map_err(|_| WRITE_ERROR)?;
    temporary.as_file().sync_all().map_err(|_| WRITE_ERROR)?;
    temporary.persist(path).map_err(|_| WRITE_ERROR)?;
    Ok(())
}

#[tauri::command]
pub async fn extension_view_save_file(
    window: WebviewWindow,
    state: State<'_, FileSaveState>,
    request: Request<'_>,
) -> Result<bool, String> {
    let slot = window_slot(window.label()).ok_or("当前窗口无法保存文件。")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("导出请求需要二进制文件内容。".into());
    };
    if bytes.len() > MAX_EXPORT_BYTES {
        return Err("导出文件大小不能超过 96 MiB。".into());
    }
    let extension_id = request
        .headers()
        .get("keyline-extension-id")
        .and_then(|value| value.to_str().ok())
        .filter(|id| super::packages::valid_id(id))
        .ok_or("导出请求缺少有效的扩展 ID。")?
        .to_owned();
    let name = suggested_name(request.headers())?;
    let app = window.app_handle().clone();
    let checked_id = extension_id.clone();
    extension_job(app.clone(), move |app| {
        check_tool_capability(app, &checked_id, ToolCapability::FilesSave)
    })
    .await?;
    let _dialog = state.begin(slot)?;
    let dialog_app = app.clone();
    let selected = tauri::async_runtime::spawn_blocking(move || {
        dialog_app
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("保存文件")
            .set_file_name(name)
            .blocking_save_file()
    })
    .await
    .map_err(friendly)?;
    let Some(selected) = selected else {
        return Ok(false);
    };
    let path = selected.into_path().map_err(|_| WRITE_ERROR)?;
    let bytes = bytes.clone();
    extension_job(app, move |app| {
        check_tool_capability(app, &extension_id, ToolCapability::FilesSave)?;
        write_export(&path, &bytes)?;
        Ok(true)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_accept_unicode_and_remove_path_components_and_windows_reserved_stems() {
        assert_eq!(sanitize_name("../旅行\\图片.webp"), "_旅行_图片.webp");
        assert_eq!(sanitize_name("  LPT¹.png... "), "_LPT¹.png");
        assert_eq!(sanitize_name("CON .tiff"), "_CON .tiff");
        assert_eq!(sanitize_name(" ... "), "导出文件");
        let long = sanitize_name(&format!("{}.jpg", "照片".repeat(100)));
        assert!(long.len() <= MAX_NAME_BYTES && long.ends_with(".jpg"));

        let mut headers = HeaderMap::new();
        headers.insert(
            "keyline-suggested-name",
            STANDARD.encode("原图.png").parse().unwrap(),
        );
        assert_eq!(suggested_name(&headers).unwrap(), "原图.png");
        headers.insert(
            "keyline-suggested-name",
            "not-a-base64-name".parse().unwrap(),
        );
        assert!(suggested_name(&headers).is_err());
    }

    #[test]
    fn saves_bytes_verbatim_and_releases_the_dialog_slot() {
        let state = FileSaveState::default();
        let active = state.begin(window_slot("launcher").unwrap()).unwrap();
        assert!(state.begin(window_slot("context").unwrap()).is_err());
        drop(active);
        assert!(state.begin(window_slot("context").unwrap()).is_ok());

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("export.bin");
        let bytes: Vec<_> = (0..=255).collect();
        write_export(&path, &bytes).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        write_export(&path, &[]).unwrap();
        assert!(std::fs::read(&path).unwrap().is_empty());
    }
}
