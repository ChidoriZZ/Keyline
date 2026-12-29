import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useI18n } from "../shared/i18n";
import "./clipboard-history.css";

interface ClipboardHistoryFileEntry {
  name: string;
  path: string;
  size: number;
}

interface ClipboardHistoryItem {
  id: string;
  kind: "text" | "image" | "files";
  text?: string;
  preview: string;
  imageWidth?: number;
  imageHeight?: number;
  imageBytes?: number;
  files?: ClipboardHistoryFileEntry[];
  sourceApp?: string;
  pinned: boolean;
  createdAtMs: number;
}

type FilterKind = "all" | "text" | "image" | "pinned";

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatRelativeTime(ms: number, tr: (zh: string, en: string) => string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 10) return tr("刚刚", "Just now");
  if (diffSec < 60) return tr(`${diffSec} 秒前`, `${diffSec}s ago`);
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return tr(`${diffMin} 分钟前`, `${diffMin}m ago`);
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return tr(`${diffHr} 小时前`, `${diffHr}h ago`);
  const diffDay = Math.floor(diffHr / 24);
  return tr(`${diffDay} 天前`, `${diffDay}d ago`);
}

export function ClipboardHistoryPanel() {
  const { tr } = useI18n();
  const [items, setItems] = useState<ClipboardHistoryItem[]>([]);
  const [query, setQuery] = useState("");
  const [filterKind, setFilterKind] = useState<FilterKind>("all");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [imageCache, setImageCache] = useState<Record<string, string>>({});
  const [statusHint, setStatusHint] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const mac = typeof navigator !== "undefined" && navigator.platform.startsWith("Mac");

  const loadItems = useCallback(async (q: string, kind: FilterKind) => {
    if (!isTauri()) return;
    try {
      const list = await invoke<ClipboardHistoryItem[]>("clipboard_history_list", {
        query: q,
        kind: kind === "all" ? "" : kind,
        limit: 120,
      });
      setItems(list);
      setSelectedIndex((prev) => (list.length === 0 ? 0 : Math.min(prev, list.length - 1)));
    } catch {
      // ignore transient errors
    }
  }, []);

  useEffect(() => {
    void loadItems(query, filterKind);
  }, [query, filterKind, loadItems]);

  useEffect(() => {
    if (!isTauri()) return;
    const unlistenOpened = listen("clipboard-history-opened", () => {
      setQuery("");
      setSelectedIndex(0);
      setStatusHint("");
      void loadItems("", filterKind);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    });
    const unlistenChanged = listen("clipboard-history-changed", () => {
      void loadItems(query, filterKind);
    });
    return () => {
      void unlistenOpened.then((fn) => fn()).catch(() => {});
      void unlistenChanged.then((fn) => fn()).catch(() => {});
    };
  }, [filterKind, loadItems, query]);

  const selectedItem = items[selectedIndex] ?? null;

  useEffect(() => {
    if (!isTauri() || !selectedItem || selectedItem.kind !== "image") return;
    if (imageCache[selectedItem.id]) return;
    let active = true;
    void invoke<string | null>("clipboard_history_get_image", { id: selectedItem.id })
      .then((dataUrl) => {
        if (active && dataUrl) {
          setImageCache((prev) => ({ ...prev, [selectedItem.id]: dataUrl }));
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [imageCache, selectedItem]);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-clip-index="${selectedIndex}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);

  const dismiss = useCallback((restoreFocus = true) => {
    if (!isTauri()) return;
    void invoke("clipboard_history_dismiss", { restoreFocus }).catch(() => {});
  }, []);

  const pasteItem = useCallback(async (item: ClipboardHistoryItem | undefined, pasteNow: boolean) => {
    if (!item || !isTauri()) return;
    try {
      await invoke("clipboard_history_paste", { id: item.id, pasteNow });
      if (!pasteNow) {
        setStatusHint(tr("已复制到剪贴板", "Copied"));
      }
    } catch {
      setStatusHint(tr("操作失败", "Failed"));
    }
  }, [tr]);

  const togglePin = useCallback(async (item: ClipboardHistoryItem | undefined) => {
    if (!item || !isTauri()) return;
    try {
      await invoke("clipboard_history_toggle_pin", { id: item.id });
      void loadItems(query, filterKind);
    } catch {
      // ignore
    }
  }, [filterKind, loadItems, query]);

  const deleteItem = useCallback(async (item: ClipboardHistoryItem | undefined) => {
    if (!item || !isTauri()) return;
    try {
      await invoke("clipboard_history_delete", { id: item.id });
      void loadItems(query, filterKind);
    } catch {
      // ignore
    }
  }, [filterKind, loadItems, query]);

  const clearHistory = useCallback(async () => {
    if (!isTauri()) return;
    try {
      await invoke("clipboard_history_clear", { keepPinned: true });
      void loadItems(query, filterKind);
    } catch {
      // ignore
    }
  }, [filterKind, loadItems, query]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = mac ? event.metaKey : event.ctrlKey;
      if (event.key === "Escape") {
        event.preventDefault();
        dismiss(true);
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSelectedIndex((idx) => (items.length === 0 ? 0 : (idx + 1) % items.length));
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSelectedIndex((idx) => (items.length === 0 ? 0 : (idx - 1 + items.length) % items.length));
        return;
      }
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        void pasteItem(items[selectedIndex], true);
        return;
      }
      if (mod && event.key >= "1" && event.key <= "9") {
        const targetIdx = Number.parseInt(event.key, 10) - 1;
        if (targetIdx < items.length) {
          event.preventDefault();
          void pasteItem(items[targetIdx], true);
        }
        return;
      }
      if (mod && event.key.toLowerCase() === "p") {
        event.preventDefault();
        void togglePin(items[selectedIndex]);
        return;
      }
      if (mod && event.key === "Backspace") {
        event.preventDefault();
        void deleteItem(items[selectedIndex]);
        return;
      }
      if (mod && event.key.toLowerCase() === "c") {
        const selection = window.getSelection()?.toString();
        if (!selection && document.activeElement !== inputRef.current) {
          event.preventDefault();
          void pasteItem(items[selectedIndex], false);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [deleteItem, dismiss, items, mac, pasteItem, selectedIndex, togglePin]);

  const textStats = useMemo(() => {
    if (!selectedItem || selectedItem.kind !== "text" || !selectedItem.text) return null;
    const chars = selectedItem.text.length;
    const lines = selectedItem.text.split(/\r?\n/).length;
    return { chars, lines };
  }, [selectedItem]);

  const modKey = mac ? "⌘" : "Ctrl+";

  return (
    <div className="clip-history-shell">
      <header className="clip-history-header">
        <div className="clip-history-search-wrap">
          <span className="clip-history-search-icon" aria-hidden="true">⌕</span>
          <input
            ref={inputRef}
            type="text"
            className="clip-history-search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            placeholder={tr("搜索剪贴板历史、来源应用或文件名…", "Filter clipboard history, source app, or filename…")}
            autoFocus
          />
          {query && (
            <button
              type="button"
              className="clip-history-clear-query"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              aria-label={tr("清空搜索", "Clear search")}
            >
              ×
            </button>
          )}
        </div>
        <div className="clip-history-filters" role="tablist" aria-label={tr("类型筛选", "Filter by type")}>
          {([
            ["all", tr("全部", "All")],
            ["text", tr("文本", "Text")],
            ["image", tr("图片", "Images")],
            ["pinned", tr("置顶", "Pinned")],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={filterKind === key}
              className={`clip-history-filter-btn${filterKind === key ? " is-active" : ""}`}
              onClick={() => {
                setFilterKind(key);
                setSelectedIndex(0);
              }}
            >
              {label}
            </button>
          ))}
          <button
            type="button"
            className="clip-history-trash-btn"
            title={tr("清空未置顶历史", "Clear unpinned history")}
            onClick={() => { void clearHistory(); }}
          >
            {tr("清空", "Clear")}
          </button>
        </div>
      </header>

      <div className="clip-history-body">
        <div className="clip-history-list" ref={listRef} role="listbox">
          {items.length === 0 ? (
            <div className="clip-history-empty">
              {query
                ? tr("没有匹配的剪贴板记录", "No matching clipboard entries")
                : tr("暂无剪贴板历史，复制文字或图片后会自动记录", "No clipboard history yet. Copy text or images to record them.")}
            </div>
          ) : (
            items.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={idx === selectedIndex}
                data-clip-index={idx}
                className={`clip-history-row${idx === selectedIndex ? " is-selected" : ""}`}
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={() => { void pasteItem(item, true); }}
              >
                <span className={`clip-history-badge kind-${item.kind}`} aria-hidden="true">
                  {item.pinned ? "★" : item.kind === "image" ? "▣" : item.kind === "files" ? "▤" : "T"}
                </span>
                <span className="clip-history-row-main">
                  <span className="clip-history-row-title">{item.preview}</span>
                  <span className="clip-history-row-sub">
                    {item.sourceApp ? `${item.sourceApp} · ` : ""}
                    {formatRelativeTime(item.createdAtMs, tr)}
                  </span>
                </span>
                {idx < 9 && (
                  <span className="clip-history-hotkey">{`${modKey}${idx + 1}`}</span>
                )}
              </button>
            ))
          )}
        </div>

        <section className="clip-history-preview">
          {!selectedItem ? (
            <div className="clip-history-preview-empty">
              {tr("选择左侧记录查看完整内容", "Select an entry to preview")}
            </div>
          ) : selectedItem.kind === "image" ? (
            <div className="clip-history-preview-image-wrap">
              {imageCache[selectedItem.id] ? (
                <img
                  src={imageCache[selectedItem.id]}
                  alt={selectedItem.preview}
                  className="clip-history-preview-image"
                />
              ) : (
                <div className="clip-history-preview-empty">{tr("加载图片中…", "Loading image…")}</div>
              )}
              <div className="clip-history-preview-meta">
                <span>
                  {selectedItem.imageWidth}×{selectedItem.imageHeight} · {formatBytes(selectedItem.imageBytes)}
                </span>
                <span>{selectedItem.sourceApp ?? ""}</span>
              </div>
            </div>
          ) : selectedItem.kind === "files" ? (
            <div className="clip-history-preview-files">
              {(selectedItem.files ?? []).map((file) => (
                <div key={file.path} className="clip-history-file-item">
                  <div className="clip-history-file-name">{file.name}</div>
                  <div className="clip-history-file-path">
                    {file.path} {file.size > 0 ? `(${formatBytes(file.size)})` : ""}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="clip-history-preview-text-wrap">
              <pre className="clip-history-preview-text">{selectedItem.text ?? selectedItem.preview}</pre>
              {textStats && (
                <div className="clip-history-preview-meta">
                  <span>
                    {tr(`${textStats.chars} 字符 · ${textStats.lines} 行`, `${textStats.chars} chars · ${textStats.lines} lines`)}
                  </span>
                  <span>
                    {selectedItem.sourceApp ? `${selectedItem.sourceApp} · ` : ""}
                    {formatRelativeTime(selectedItem.createdAtMs, tr)}
                  </span>
                </div>
              )}
            </div>
          )}

          {selectedItem && (
            <div className="clip-history-actions">
              <button
                type="button"
                className="clip-action-primary"
                onClick={() => { void pasteItem(selectedItem, true); }}
              >
                {tr("↵ 直接粘贴", "↵ Paste")}
              </button>
              <button
                type="button"
                className="clip-action-secondary"
                onClick={() => { void pasteItem(selectedItem, false); }}
              >
                {tr("仅复制", "Copy")}
              </button>
              <button
                type="button"
                className="clip-action-secondary"
                onClick={() => { void togglePin(selectedItem); }}
              >
                {selectedItem.pinned ? tr("取消置顶", "Unpin") : tr(`${modKey}P 置顶`, `${modKey}P Pin`)}
              </button>
              <button
                type="button"
                className="clip-action-danger"
                onClick={() => { void deleteItem(selectedItem); }}
              >
                {tr("删除", "Delete")}
              </button>
              {statusHint && <span className="clip-status-hint">{statusHint}</span>}
            </div>
          )}
        </section>
      </div>

      <footer className="clip-history-footer">
        <span>{tr(`↵ 粘贴 · ${modKey}1~9 速贴 · ${modKey}P 置顶 · ${modKey}⌫ 删除 · Esc 关闭`, `↵ Paste · ${modKey}1–9 Quick Paste · ${modKey}P Pin · ${modKey}⌫ Delete · Esc Close`)}</span>
        <span>{tr(`共 ${items.length} 条`, `${items.length} items`)}</span>
      </footer>
    </div>
  );
}
