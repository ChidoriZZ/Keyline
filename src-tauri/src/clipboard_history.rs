use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_clipboard_manager::ClipboardExt;

use crate::{
    platform::{self, FocusAnchor},
    system_clipboard::{self, ClipboardSnapshot},
};

const MAX_HISTORY_ITEMS: usize = 200;
const MAX_STORED_TEXT_BYTES: usize = 64 * 1024;
const MAX_STORED_IMAGE_BYTES: usize = 16 * 1024 * 1024;
const WATCHER_POLL_MS: u64 = 450;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClipboardHistoryFileEntry {
    pub name: String,
    pub path: String,
    pub size: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClipboardHistoryItem {
    pub id: String,
    pub kind: String, // "text" | "image" | "files"
    pub hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    pub preview: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_rel_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<ClipboardHistoryFileEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_app: Option<String>,
    #[serde(default)]
    pub pinned: bool,
    pub created_at_ms: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClipboardHistoryItemView {
    pub id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    pub preview: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<ClipboardHistoryFileEntry>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_app: Option<String>,
    pub pinned: bool,
    pub created_at_ms: u64,
}

impl From<&ClipboardHistoryItem> for ClipboardHistoryItemView {
    fn from(item: &ClipboardHistoryItem) -> Self {
        Self {
            id: item.id.clone(),
            kind: item.kind.clone(),
            text: item.text.clone(),
            preview: item.preview.clone(),
            image_width: item.image_width,
            image_height: item.image_height,
            image_bytes: item.image_bytes,
            files: item.files.clone(),
            source_app: item.source_app.clone(),
            pinned: item.pinned,
            created_at_ms: item.created_at_ms,
        }
    }
}

#[derive(Default)]
struct StoreInner {
    data_dir: Option<PathBuf>,
    items: Vec<ClipboardHistoryItem>,
}

pub(crate) struct ClipboardHistoryState {
    inner: Mutex<StoreInner>,
    previous_focus: Mutex<Option<FocusAnchor>>,
    suppress_until_ms: AtomicU64,
    watcher_started: AtomicBool,
}

impl Default for ClipboardHistoryState {
    fn default() -> Self {
        Self {
            inner: Mutex::new(StoreInner::default()),
            previous_focus: Mutex::new(None),
            suppress_until_ms: AtomicU64::new(0),
            watcher_started: AtomicBool::new(false),
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn truncate_utf8(raw: &str, max_bytes: usize) -> String {
    if raw.len() <= max_bytes {
        return raw.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    raw[..end].to_owned()
}

fn make_text_preview(text: &str) -> String {
    let compact: String = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .take(3)
        .collect::<Vec<_>>()
        .join(" ");
    let base = if compact.is_empty() {
        text.trim()
    } else {
        compact.as_str()
    };
    base.chars().take(160).collect()
}

fn format_bytes(bytes: u64) -> String {
    if bytes >= 1024 * 1024 {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    } else if bytes >= 1024 {
        format!("{:.0} KB", bytes as f64 / 1024.0)
    } else {
        format!("{bytes} B")
    }
}

fn history_file_path(dir: &Path) -> PathBuf {
    dir.join("history.json")
}

fn images_dir_path(dir: &Path) -> PathBuf {
    dir.join("images")
}

fn load_items_from_disk(dir: &Path) -> Vec<ClipboardHistoryItem> {
    let path = history_file_path(dir);
    let Ok(raw) = fs::read(&path) else {
        return Vec::new();
    };
    serde_json::from_slice::<Vec<ClipboardHistoryItem>>(&raw).unwrap_or_default()
}

fn persist_items_to_disk(dir: &Path, items: &[ClipboardHistoryItem]) {
    if fs::create_dir_all(dir).is_err() {
        return;
    }
    let path = history_file_path(dir);
    let Ok(tmp) = tempfile::NamedTempFile::new_in(dir) else {
        return;
    };
    if serde_json::to_writer(tmp.as_file(), items).is_ok() {
        let _ = tmp.persist(&path);
    }
    cleanup_orphan_images(dir, items);
}

fn cleanup_orphan_images(dir: &Path, items: &[ClipboardHistoryItem]) {
    let img_dir = images_dir_path(dir);
    let Ok(entries) = fs::read_dir(&img_dir) else {
        return;
    };
    let live: HashSet<&str> = items
        .iter()
        .filter_map(|it| it.image_rel_path.as_deref())
        .collect();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let rel = format!("images/{}", name.to_string_lossy());
        if !live.contains(rel.as_str()) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn sort_and_trim(items: &mut Vec<ClipboardHistoryItem>, max_items: usize) {
    items.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then_with(|| b.created_at_ms.cmp(&a.created_at_ms))
    });
    if items.len() <= max_items {
        return;
    }
    let mut kept = Vec::with_capacity(max_items);
    let mut unpinned_count = 0usize;
    let pinned_count = items.iter().filter(|i| i.pinned).count();
    let max_unpinned = max_items.saturating_sub(pinned_count);
    for item in items.drain(..) {
        if item.pinned {
            kept.push(item);
        } else if unpinned_count < max_unpinned {
            unpinned_count += 1;
            kept.push(item);
        }
    }
    *items = kept;
}

#[cfg(target_os = "macos")]
fn current_frontmost_app_name() -> Option<String> {
    use objc2::rc::autoreleasepool;
    use objc2_app_kit::NSWorkspace;
    autoreleasepool(|_| {
        NSWorkspace::sharedWorkspace()
            .frontmostApplication()
            .and_then(|app| app.localizedName())
            .map(|name| name.to_string())
            .filter(|s| !s.trim().is_empty())
    })
}

#[cfg(not(target_os = "macos"))]
fn current_frontmost_app_name() -> Option<String> {
    None
}

impl ClipboardHistoryState {
    fn ensure_loaded(&self, dir: PathBuf) {
        let mut guard = self.inner.lock().unwrap();
        if guard.data_dir.is_none() {
            let mut items = load_items_from_disk(&dir);
            sort_and_trim(&mut items, MAX_HISTORY_ITEMS);
            guard.data_dir = Some(dir);
            guard.items = items;
        }
    }

    pub(crate) fn set_previous_focus(&self, anchor: Option<FocusAnchor>) {
        *self.previous_focus.lock().unwrap() = anchor;
    }

    pub(crate) fn take_previous_focus(&self) -> Option<FocusAnchor> {
        self.previous_focus.lock().unwrap().take()
    }

    fn record_snapshot(&self, snapshot: ClipboardSnapshot, source_app: Option<String>) -> bool {
        let ts = now_ms();
        let mut guard = self.inner.lock().unwrap();
        let Some(dir) = guard.data_dir.clone() else {
            return false;
        };

        let new_item = match snapshot {
            ClipboardSnapshot::Text(raw) => {
                let text = truncate_utf8(&raw, MAX_STORED_TEXT_BYTES);
                if text.trim().is_empty() {
                    return false;
                }
                let hash = sha256_hex(format!("text:{text}").as_bytes());
                if let Some(existing) = guard.items.iter_mut().find(|it| it.hash == hash) {
                    existing.created_at_ms = ts;
                    if source_app.is_some() {
                        existing.source_app = source_app;
                    }
                    sort_and_trim(&mut guard.items, MAX_HISTORY_ITEMS);
                    persist_items_to_disk(&dir, &guard.items);
                    return true;
                }
                let preview = make_text_preview(&text);
                ClipboardHistoryItem {
                    id: uuid::Uuid::new_v4().to_string(),
                    kind: "text".to_owned(),
                    hash,
                    text: Some(text),
                    preview,
                    image_rel_path: None,
                    image_width: None,
                    image_height: None,
                    image_bytes: None,
                    files: None,
                    source_app,
                    pinned: false,
                    created_at_ms: ts,
                }
            }
            ClipboardSnapshot::Image { png, width, height } => {
                if png.is_empty() || png.len() > MAX_STORED_IMAGE_BYTES {
                    return false;
                }
                let hash = sha256_hex(&png);
                if let Some(existing) = guard.items.iter_mut().find(|it| it.hash == hash) {
                    existing.created_at_ms = ts;
                    if source_app.is_some() {
                        existing.source_app = source_app;
                    }
                    sort_and_trim(&mut guard.items, MAX_HISTORY_ITEMS);
                    persist_items_to_disk(&dir, &guard.items);
                    return true;
                }
                let id = uuid::Uuid::new_v4().to_string();
                let img_dir = images_dir_path(&dir);
                if fs::create_dir_all(&img_dir).is_err() {
                    return false;
                }
                let rel_path = format!("images/{id}.png");
                let abs_path = dir.join(&rel_path);
                if fs::write(&abs_path, &png).is_err() {
                    return false;
                }
                let bytes_len = png.len() as u64;
                ClipboardHistoryItem {
                    id,
                    kind: "image".to_owned(),
                    hash,
                    text: None,
                    preview: format!("Image: {width}×{height} ({})", format_bytes(bytes_len)),
                    image_rel_path: Some(rel_path),
                    image_width: Some(width),
                    image_height: Some(height),
                    image_bytes: Some(bytes_len),
                    files: None,
                    source_app,
                    pinned: false,
                    created_at_ms: ts,
                }
            }
            ClipboardSnapshot::Files(paths) => {
                let mut entries = Vec::new();
                for path in paths.iter().take(12) {
                    let Ok(meta) = fs::metadata(path) else {
                        continue;
                    };
                    let Some(name) = path.file_name().map(|n| n.to_string_lossy().to_string()) else {
                        continue;
                    };
                    entries.push(ClipboardHistoryFileEntry {
                        name,
                        path: path.to_string_lossy().to_string(),
                        size: if meta.is_file() { meta.len() } else { 0 },
                    });
                }
                if entries.is_empty() {
                    return false;
                }
                let joined = entries
                    .iter()
                    .map(|e| e.path.as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                let hash = sha256_hex(format!("files:{joined}").as_bytes());
                if let Some(existing) = guard.items.iter_mut().find(|it| it.hash == hash) {
                    existing.created_at_ms = ts;
                    if source_app.is_some() {
                        existing.source_app = source_app;
                    }
                    sort_and_trim(&mut guard.items, MAX_HISTORY_ITEMS);
                    persist_items_to_disk(&dir, &guard.items);
                    return true;
                }
                let preview = if entries.len() == 1 {
                    entries[0].name.clone()
                } else {
                    format!("{} (+{} files)", entries[0].name, entries.len() - 1)
                };
                ClipboardHistoryItem {
                    id: uuid::Uuid::new_v4().to_string(),
                    kind: "files".to_owned(),
                    hash,
                    text: None,
                    preview,
                    image_rel_path: None,
                    image_width: None,
                    image_height: None,
                    image_bytes: None,
                    files: Some(entries),
                    source_app,
                    pinned: false,
                    created_at_ms: ts,
                }
            }
        };

        guard.items.insert(0, new_item);
        sort_and_trim(&mut guard.items, MAX_HISTORY_ITEMS);
        persist_items_to_disk(&dir, &guard.items);
        true
    }
}

pub(crate) fn start_watcher(app: &AppHandle) {
    let state = app.state::<ClipboardHistoryState>();
    if state
        .watcher_started
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let Ok(data_dir) = app
        .path()
        .app_data_dir()
        .map(|d| d.join("clipboard-history"))
    else {
        return;
    };
    state.ensure_loaded(data_dir);

    let handle = app.clone();
    std::thread::Builder::new()
        .name("keyline-clipboard-watcher".into())
        .spawn(move || {
            let mut last_seq = system_clipboard::current_sequence().unwrap_or(0);
            loop {
                std::thread::sleep(Duration::from_millis(WATCHER_POLL_MS));
                let Some(seq) = system_clipboard::current_sequence() else {
                    continue;
                };
                if seq == last_seq {
                    continue;
                }
                last_seq = seq;

                let state = handle.state::<ClipboardHistoryState>();
                if now_ms() < state.suppress_until_ms.load(Ordering::Acquire) {
                    continue;
                }
                if let Some((_snap_seq, snapshot)) = system_clipboard::read_snapshot() {
                    let source_app = current_frontmost_app_name();
                    if state.record_snapshot(snapshot, source_app) {
                        let _ = handle.emit("clipboard-history-changed", ());
                    }
                }
            }
        })
        .ok();
}

#[tauri::command]
pub(crate) fn clipboard_history_list(
    state: State<'_, ClipboardHistoryState>,
    query: Option<String>,
    kind: Option<String>,
    limit: Option<usize>,
) -> Vec<ClipboardHistoryItemView> {
    let guard = state.inner.lock().unwrap();
    let q = query.unwrap_or_default().trim().to_lowercase();
    let kind_filter = kind.unwrap_or_default().trim().to_lowercase();
    let cap = limit.unwrap_or(120).clamp(1, MAX_HISTORY_ITEMS);

    guard
        .items
        .iter()
        .filter(|item| match kind_filter.as_str() {
            "text" => item.kind == "text",
            "image" => item.kind == "image",
            "files" => item.kind == "files",
            "pinned" => item.pinned,
            _ => true,
        })
        .filter(|item| {
            if q.is_empty() {
                return true;
            }
            if item.preview.to_lowercase().contains(&q) {
                return true;
            }
            if item
                .text
                .as_deref()
                .is_some_and(|t| t.to_lowercase().contains(&q))
            {
                return true;
            }
            if item
                .source_app
                .as_deref()
                .is_some_and(|s| s.to_lowercase().contains(&q))
            {
                return true;
            }
            if item.files.as_ref().is_some_and(|files| {
                files
                    .iter()
                    .any(|f| f.name.to_lowercase().contains(&q) || f.path.to_lowercase().contains(&q))
            }) {
                return true;
            }
            false
        })
        .take(cap)
        .map(ClipboardHistoryItemView::from)
        .collect()
}

#[tauri::command]
pub(crate) fn clipboard_history_get_image(
    state: State<'_, ClipboardHistoryState>,
    id: String,
) -> Result<Option<String>, String> {
    let guard = state.inner.lock().unwrap();
    let Some(dir) = guard.data_dir.as_ref() else {
        return Ok(None);
    };
    let Some(item) = guard.items.iter().find(|it| it.id == id) else {
        return Ok(None);
    };
    let Some(rel) = item.image_rel_path.as_deref() else {
        return Ok(None);
    };
    let abs = dir.join(rel);
    let Ok(bytes) = fs::read(abs) else {
        return Ok(None);
    };
    Ok(Some(format!(
        "data:image/png;base64,{}",
        BASE64_STANDARD.encode(&bytes)
    )))
}

#[tauri::command]
pub(crate) fn clipboard_history_toggle_pin(
    app: AppHandle,
    state: State<'_, ClipboardHistoryState>,
    id: String,
) -> Result<bool, String> {
    let mut guard = state.inner.lock().unwrap();
    let Some(dir) = guard.data_dir.clone() else {
        return Err("剪贴板历史未初始化。".into());
    };
    let Some(item) = guard.items.iter_mut().find(|it| it.id == id) else {
        return Err("未找到该剪贴板记录。".into());
    };
    item.pinned = !item.pinned;
    let next_pinned = item.pinned;
    sort_and_trim(&mut guard.items, MAX_HISTORY_ITEMS);
    persist_items_to_disk(&dir, &guard.items);
    drop(guard);
    let _ = app.emit("clipboard-history-changed", ());
    Ok(next_pinned)
}

#[tauri::command]
pub(crate) fn clipboard_history_delete(
    app: AppHandle,
    state: State<'_, ClipboardHistoryState>,
    id: String,
) -> Result<(), String> {
    let mut guard = state.inner.lock().unwrap();
    let Some(dir) = guard.data_dir.clone() else {
        return Ok(());
    };
    guard.items.retain(|it| it.id != id);
    persist_items_to_disk(&dir, &guard.items);
    drop(guard);
    let _ = app.emit("clipboard-history-changed", ());
    Ok(())
}

#[tauri::command]
pub(crate) fn clipboard_history_clear(
    app: AppHandle,
    state: State<'_, ClipboardHistoryState>,
    keep_pinned: Option<bool>,
) -> Result<(), String> {
    let mut guard = state.inner.lock().unwrap();
    let Some(dir) = guard.data_dir.clone() else {
        return Ok(());
    };
    if keep_pinned.unwrap_or(true) {
        guard.items.retain(|it| it.pinned);
    } else {
        guard.items.clear();
    }
    persist_items_to_disk(&dir, &guard.items);
    drop(guard);
    let _ = app.emit("clipboard-history-changed", ());
    Ok(())
}

#[tauri::command]
pub(crate) async fn clipboard_history_paste(
    app: AppHandle,
    state: State<'_, ClipboardHistoryState>,
    id: String,
    paste_now: Option<bool>,
) -> Result<(), String> {
    let (item, data_dir) = {
        let mut guard = state.inner.lock().unwrap();
        let dir = guard.data_dir.clone();
        let found = guard.items.iter_mut().find(|it| it.id == id).map(|it| {
            it.created_at_ms = now_ms();
            it.clone()
        });
        if let (Some(ref d), true) = (&dir, found.is_some()) {
            sort_and_trim(&mut guard.items, MAX_HISTORY_ITEMS);
            persist_items_to_disk(d, &guard.items);
        }
        (found, dir)
    };
    let Some(item) = item else {
        return Err("未找到该剪贴板记录。".into());
    };

    // Suppress self-capture for 1.5s while writing back to system clipboard
    state
        .suppress_until_ms
        .store(now_ms().saturating_add(1500), Ordering::Release);

    match item.kind.as_str() {
        "text" => {
            if let Some(text) = item.text.as_deref() {
                app.clipboard()
                    .write_text(text)
                    .map_err(|_| "无法写入剪贴板。".to_owned())?;
            }
        }
        "image" => {
            if let (Some(dir), Some(rel)) = (data_dir.as_ref(), item.image_rel_path.as_deref()) {
                let bytes = fs::read(dir.join(rel)).map_err(|_| "图片文件已丢失。".to_owned())?;
                let decoded = system_clipboard::decode_png(&bytes)
                    .ok_or_else(|| "无法解码剪贴板图片。".to_owned())?;
                let img = tauri::image::Image::new(
                    decoded.as_raw(),
                    decoded.width(),
                    decoded.height(),
                );
                app.clipboard()
                    .write_image(&img)
                    .map_err(|_| "无法写入剪贴板图片。".to_owned())?;
            }
        }
        "files" => {
            if let Some(files) = item.files.as_ref() {
                let paths: Vec<PathBuf> = files.iter().map(|f| PathBuf::from(&f.path)).collect();
                system_clipboard::write_file_paths(&paths)?;
            }
        }
        _ => {}
    }

    let _ = app.emit("clipboard-history-changed", ());

    let should_paste = paste_now.unwrap_or(true);
    let anchor = state.take_previous_focus();
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = handle.get_webview_window(crate::launcher::CLIPBOARD_HISTORY_WINDOW_LABEL)
        {
            let _ = win.hide();
        }
        if let Some(prev) = anchor {
            platform::restore_focus(prev);
        }
    });

    if should_paste {
        tauri::async_runtime::spawn_blocking(|| {
            std::thread::sleep(Duration::from_millis(95));
            platform::synthesize_paste();
        });
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn clipboard_history_dismiss(
    app: AppHandle,
    state: State<'_, ClipboardHistoryState>,
    restore_focus: Option<bool>,
) {
    let anchor = if restore_focus.unwrap_or(true) {
        state.take_previous_focus()
    } else {
        let _ = state.take_previous_focus();
        None
    };
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = handle.get_webview_window(crate::launcher::CLIPBOARD_HISTORY_WINDOW_LABEL)
        {
            let _ = win.hide();
        }
        if let Some(prev) = anchor {
            platform::restore_focus(prev);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deduplicates_text_and_preserves_pinned_items_on_trim() {
        let dir = tempfile::tempdir().unwrap();
        let state = ClipboardHistoryState::default();
        state.ensure_loaded(dir.path().to_path_buf());

        assert!(state.record_snapshot(
            ClipboardSnapshot::Text("hello keyline".into()),
            Some("Chrome".into())
        ));
        assert!(state.record_snapshot(
            ClipboardSnapshot::Text("second entry".into()),
            Some("Antigravity".into())
        ));
        // Duplicate text should bump instead of duplicating
        assert!(state.record_snapshot(
            ClipboardSnapshot::Text("hello keyline".into()),
            Some("WeChat".into())
        ));

        let guard = state.inner.lock().unwrap();
        assert_eq!(guard.items.len(), 2);
        assert_eq!(guard.items[0].text.as_deref(), Some("hello keyline"));
        assert_eq!(guard.items[0].source_app.as_deref(), Some("WeChat"));
    }

    #[test]
    fn persists_and_reloads_history_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        {
            let state = ClipboardHistoryState::default();
            state.ensure_loaded(dir.path().to_path_buf());
            assert!(state.record_snapshot(
                ClipboardSnapshot::Text("saved snippet".into()),
                Some("Terminal".into())
            ));
        }
        let reloaded = load_items_from_disk(dir.path());
        assert_eq!(reloaded.len(), 1);
        assert_eq!(reloaded[0].text.as_deref(), Some("saved snippet"));
    }
}
