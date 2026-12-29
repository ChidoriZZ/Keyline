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
  kind: "text" | "image" | "files" | "snippet";
  title?: string;
  keyword?: string;
  text?: string;
  preview: string;
  imageWidth?: number;
  imageHeight?: number;
  imageBytes?: number;
  files?: ClipboardHistoryFileEntry[];
  sourceApp?: string;
  sourceAppIcon?: string;
  pinned: boolean;
  createdAtMs: number;
}

type FilterKind = "all" | "text" | "image" | "snippet" | "pinned";
const FILTER_ORDER: readonly FilterKind[] = ["all", "text", "image", "snippet", "pinned"];

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const URL_RE = /^https?:\/\/[^\s]+$/;

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatTimeLabel(ms: number, tr: (zh: string, en: string) => string): string {
  const date = new Date(ms);
  const now = new Date();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return `${tr("今天", "Today")} ${hh}:${mm}`;
  const diffDays = Math.floor((now.getTime() - ms) / 86_400_000);
  if (diffDays === 1) return `${tr("昨天", "Yesterday")} ${hh}:${mm}`;
  return `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
}

export function ClipboardHistoryPanel() {
  const { tr } = useI18n();
  const [items, setItems] = useState<ClipboardHistoryItem[]>([]);
  const [query, setQuery] = useState("");
  const [filterKind, setFilterKind] = useState<FilterKind>("all");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [imageCache, setImageCache] = useState<Record<string, string>>({});
  const [statusHint, setStatusHint] = useState("");

  // Inline Snippet editor state
  const [editingSnippet, setEditingSnippet] = useState<{
    id?: string;
    title: string;
    keyword: string;
    text: string;
  } | null>(null);
  const [snippetError, setSnippetError] = useState("");

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const mac = typeof navigator !== "undefined" && navigator.platform.startsWith("Mac");
  const modKey = mac ? "⌘" : "Ctrl+";

  const loadItems = useCallback(async (q: string, kind: FilterKind) => {
    if (!isTauri()) return;
    try {
      const list = await invoke<ClipboardHistoryItem[]>("clipboard_history_list", {
        query: q,
        kind: kind === "all" ? "" : kind,
        limit: 150,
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
      setEditingSnippet(null);
      setSnippetError("");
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

  const pasteItem = useCallback(
    async (item: ClipboardHistoryItem | undefined, pasteNow: boolean) => {
      if (!item || !isTauri()) return;
      try {
        await invoke("clipboard_history_paste", { id: item.id, pasteNow });
        if (!pasteNow) {
          setStatusHint(tr("已复制", "Copied"));
          setTimeout(() => setStatusHint(""), 1200);
        }
      } catch {
        setStatusHint(tr("粘贴失败", "Failed"));
      }
    },
    [tr],
  );

  const togglePin = useCallback(
    async (item: ClipboardHistoryItem | undefined) => {
      if (!item || !isTauri() || item.kind === "snippet") return;
      try {
        await invoke("clipboard_history_toggle_pin", { id: item.id });
        void loadItems(query, filterKind);
      } catch {
        // ignore
      }
    },
    [filterKind, loadItems, query],
  );

  const deleteItem = useCallback(
    async (item: ClipboardHistoryItem | undefined) => {
      if (!item || !isTauri()) return;
      try {
        await invoke("clipboard_history_delete", { id: item.id });
        void loadItems(query, filterKind);
      } catch {
        // ignore
      }
    },
    [filterKind, loadItems, query],
  );

  const clearHistory = useCallback(async () => {
    if (!isTauri()) return;
    try {
      await invoke("clipboard_history_clear", { keepPinned: true });
      void loadItems(query, filterKind);
    } catch {
      // ignore
    }
  }, [filterKind, loadItems, query]);

  const saveSnippet = useCallback(async () => {
    if (!editingSnippet || !isTauri()) return;
    const title = editingSnippet.title.trim();
    const text = editingSnippet.text;
    if (!title || !text.trim()) {
      setSnippetError(tr("请填写短语标题与内容", "Title and content are required"));
      return;
    }
    try {
      await invoke("clipboard_history_upsert_snippet", {
        id: editingSnippet.id ?? null,
        title,
        keyword: editingSnippet.keyword.trim() || null,
        text,
      });
      setEditingSnippet(null);
      setSnippetError("");
      void loadItems(query, filterKind);
      requestAnimationFrame(() => inputRef.current?.focus());
    } catch (err) {
      setSnippetError(typeof err === "string" ? err : tr("保存失败", "Save failed"));
    }
  }, [editingSnippet, filterKind, loadItems, query, tr]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = mac ? event.metaKey : event.ctrlKey;

      if (editingSnippet) {
        if (event.key === "Escape") {
          event.preventDefault();
          setEditingSnippet(null);
          setSnippetError("");
          requestAnimationFrame(() => inputRef.current?.focus());
        } else if (mod && event.key === "Enter") {
          event.preventDefault();
          void saveSnippet();
        }
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        if (query) {
          setQuery("");
          setSelectedIndex(0);
          inputRef.current?.focus();
        } else {
          dismiss(true);
        }
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        const curIdx = FILTER_ORDER.indexOf(filterKind);
        const nextIdx = event.shiftKey
          ? (curIdx - 1 + FILTER_ORDER.length) % FILTER_ORDER.length
          : (curIdx + 1) % FILTER_ORDER.length;
        setFilterKind(FILTER_ORDER[nextIdx]);
        setSelectedIndex(0);
        return;
      }
      if (event.key === "ArrowDown" || (event.ctrlKey && event.key.toLowerCase() === "n")) {
        event.preventDefault();
        setSelectedIndex((idx) => (items.length === 0 ? 0 : (idx + 1) % items.length));
        return;
      }
      if (event.key === "ArrowUp" || (event.ctrlKey && event.key.toLowerCase() === "p")) {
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
      if (mod && event.key.toLowerCase() === "f") {
        event.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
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
  }, [deleteItem, dismiss, editingSnippet, filterKind, items, mac, pasteItem, query, saveSnippet, selectedIndex, togglePin]);

  const textMeta = useMemo(() => {
    if (!selectedItem || (selectedItem.kind !== "text" && selectedItem.kind !== "snippet") || !selectedItem.text) {
      return null;
    }
    const trimmed = selectedItem.text.trim();
    const chars = selectedItem.text.length;
    const lines = selectedItem.text.split(/\r?\n/).length;
    const hexColor = HEX_COLOR_RE.test(trimmed) ? trimmed : null;
    const url = URL_RE.test(trimmed) ? trimmed : null;
    return { chars, lines, hexColor, url };
  }, [selectedItem]);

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
            placeholder={tr("搜索剪贴板、短语关键词、来源应用…", "Filter clipboard, snippets, or source app…")}
            autoFocus
          />
          {query && (
            <button
              type="button"
              className="clip-history-clear-query"
              onClick={() => {
                setQuery("");
                setSelectedIndex(0);
                inputRef.current?.focus();
              }}
              aria-label={tr("清空搜索", "Clear search")}
            >
              ×
            </button>
          )}
        </div>
        <div className="clip-history-filters" role="tablist" aria-label={tr("筛选", "Filter")}>
          {([
            ["all", tr("全部", "All")],
            ["text", tr("文本", "Text")],
            ["image", tr("图片", "Images")],
            ["snippet", tr("短语", "Snippets")],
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
                inputRef.current?.focus();
              }}
            >
              {label}
            </button>
          ))}
          <button
            type="button"
            className="clip-history-new-snippet-btn"
            title={tr("新建常用短语", "New Snippet")}
            onClick={() => {
              setSnippetError("");
              setEditingSnippet({ title: "", keyword: "", text: "" });
            }}
          >
            {tr("+ 短语", "+ Snippet")}
          </button>
        </div>
      </header>

      <div className="clip-history-body">
        <div className="clip-history-list" ref={listRef} role="listbox">
          {items.length === 0 ? (
            <div className="clip-history-empty">
              {query
                ? tr("没有匹配记录", "No matching entries")
                : filterKind === "snippet"
                  ? tr("暂无常用短语，点右上角「+ 短语」添加邮箱、地址或常用模板", "No snippets yet. Click + Snippet to add one.")
                  : tr("暂无剪贴板历史，复制文字或图片后会自动记录", "No clipboard history yet.")}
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
                onClick={() => {
                  setEditingSnippet(null);
                  setSelectedIndex(idx);
                }}
                onDoubleClick={() => {
                  void pasteItem(item, true);
                }}
              >
                {item.sourceAppIcon ? (
                  <img
                    src={item.sourceAppIcon}
                    alt=""
                    className="clip-history-app-icon"
                    draggable={false}
                  />
                ) : (
                  <span className={`clip-history-badge kind-${item.kind}`} aria-hidden="true">
                    {item.kind === "snippet" ? "✦" : item.kind === "image" ? "▣" : item.kind === "files" ? "▤" : "T"}
                  </span>
                )}
                <span className="clip-history-row-title">{item.preview}</span>
                {item.pinned && item.kind !== "snippet" && (
                  <span className="clip-history-pin-dot" title={tr("已置顶", "Pinned")}>★</span>
                )}
                {idx < 9 && (
                  <span className="clip-history-hotkey">{`${modKey}${idx + 1}`}</span>
                )}
              </button>
            ))
          )}
        </div>

        <section className="clip-history-preview">
          {editingSnippet ? (
            <div className="clip-snippet-editor">
              <div className="clip-snippet-editor-title">
                {editingSnippet.id ? tr("编辑常用短语", "Edit Snippet") : tr("新建常用短语", "New Snippet")}
              </div>
              <div className="clip-snippet-fields">
                <input
                  type="text"
                  className="clip-snippet-input"
                  value={editingSnippet.title}
                  onChange={(e) => setEditingSnippet({ ...editingSnippet, title: e.target.value })}
                  placeholder={tr("标题（如：常用邮箱 / 部署命令）", "Title (e.g. Work Email)")}
                  autoFocus
                />
                <input
                  type="text"
                  className="clip-snippet-input"
                  value={editingSnippet.keyword}
                  onChange={(e) => setEditingSnippet({ ...editingSnippet, keyword: e.target.value })}
                  placeholder={tr("检索关键词（可选，如：mail / deploy）", "Search keyword (optional)")}
                />
              </div>
              <textarea
                className="clip-snippet-textarea"
                value={editingSnippet.text}
                onChange={(e) => setEditingSnippet({ ...editingSnippet, text: e.target.value })}
                placeholder={tr("输入要快捷粘贴的正文内容…", "Snippet content…")}
              />
              {snippetError && <div className="clip-snippet-error">{snippetError}</div>}
              <div className="clip-history-actions">
                <button
                  type="button"
                  className="clip-action-primary"
                  onClick={() => { void saveSnippet(); }}
                >
                  {tr(`${modKey}↵ 保存短语`, `${modKey}↵ Save`)}
                </button>
                <button
                  type="button"
                  className="clip-action-secondary"
                  onClick={() => {
                    setEditingSnippet(null);
                    setSnippetError("");
                    requestAnimationFrame(() => inputRef.current?.focus());
                  }}
                >
                  {tr("取消", "Cancel")}
                </button>
              </div>
            </div>
          ) : !selectedItem ? (
            <div className="clip-history-preview-empty">
              {tr("单击左侧条目预览 · 双击或回车直接粘贴", "Click an entry to preview · Double-click or Enter to paste")}
            </div>
          ) : (
            <>
              {selectedItem.kind === "image" ? (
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
                  {selectedItem.kind === "snippet" && (
                    <div className="clip-snippet-header-bar">
                      <span className="clip-snippet-badge-title">{selectedItem.title}</span>
                      {selectedItem.keyword && (
                        <span className="clip-snippet-badge-kw">{selectedItem.keyword}</span>
                      )}
                    </div>
                  )}
                  {textMeta?.hexColor && (
                    <div className="clip-color-swatch-bar">
                      <span className="clip-color-swatch" style={{ background: textMeta.hexColor }} />
                      <span className="clip-color-label">{textMeta.hexColor}</span>
                    </div>
                  )}
                  <pre className="clip-history-preview-text">{selectedItem.text ?? selectedItem.preview}</pre>
                </div>
              )}

              <div className="clip-history-preview-meta">
                <span className="clip-meta-app">
                  {selectedItem.sourceAppIcon && (
                    <img src={selectedItem.sourceAppIcon} alt="" className="clip-meta-app-icon" />
                  )}
                  <span>{selectedItem.sourceApp ?? tr("剪贴板", "Clipboard")}</span>
                  <span className="clip-meta-dot">·</span>
                  <span>{formatTimeLabel(selectedItem.createdAtMs, tr)}</span>
                </span>
                <span className="clip-meta-stats">
                  {selectedItem.kind === "image"
                    ? `${selectedItem.imageWidth ?? 0}×${selectedItem.imageHeight ?? 0} · ${formatBytes(selectedItem.imageBytes)}`
                    : textMeta
                      ? tr(`${textMeta.chars} 字 · ${textMeta.lines} 行`, `${textMeta.chars} chars · ${textMeta.lines} lines`)
                      : selectedItem.files
                        ? tr(`${selectedItem.files.length} 个文件`, `${selectedItem.files.length} files`)
                        : ""}
                </span>
              </div>

              <div className="clip-history-actions">
                <button
                  type="button"
                  className="clip-action-primary"
                  onClick={() => { void pasteItem(selectedItem, true); }}
                >
                  {tr("↵ 粘贴", "↵ Paste")}
                </button>
                <button
                  type="button"
                  className="clip-action-secondary"
                  onClick={() => { void pasteItem(selectedItem, false); }}
                >
                  {tr("仅复制", "Copy")}
                </button>
                {selectedItem.kind === "snippet" ? (
                  <button
                    type="button"
                    className="clip-action-secondary"
                    onClick={() => {
                      setSnippetError("");
                      setEditingSnippet({
                        id: selectedItem.id,
                        title: selectedItem.title ?? "",
                        keyword: selectedItem.keyword ?? "",
                        text: selectedItem.text ?? "",
                      });
                    }}
                  >
                    {tr("编辑", "Edit")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="clip-action-secondary"
                    onClick={() => { void togglePin(selectedItem); }}
                  >
                    {selectedItem.pinned ? tr("取消置顶", "Unpin") : tr(`${modKey}P 置顶`, `${modKey}P Pin`)}
                  </button>
                )}
                {selectedItem.kind === "text" && selectedItem.text && (
                  <button
                    type="button"
                    className="clip-action-secondary"
                    onClick={() => {
                      setSnippetError("");
                      setEditingSnippet({
                        title: selectedItem.preview.slice(0, 24),
                        keyword: "",
                        text: selectedItem.text ?? "",
                      });
                    }}
                  >
                    {tr("存为短语", "Save Snippet")}
                  </button>
                )}
                <button
                  type="button"
                  className="clip-action-ghost-danger"
                  title={tr(`${modKey}⌫ 删除此条`, `${modKey}⌫ Delete`)}
                  onClick={() => { void deleteItem(selectedItem); }}
                >
                  {tr("删除", "Delete")}
                </button>
                {statusHint && <span className="clip-status-hint">{statusHint}</span>}
              </div>
            </>
          )}
        </section>
      </div>

      <footer className="clip-history-footer">
        <span>
          {tr(
            `↵ / 双击粘贴 · ${modKey}1~9 速贴 · Tab 切分类 · ${modKey}P 置顶 · ${modKey}⌫ 删除 · Esc 关闭`,
            `↵ / Double-click Paste · ${modKey}1–9 Quick Paste · Tab Filter · ${modKey}P Pin · ${modKey}⌫ Delete · Esc Close`,
          )}
        </span>
        <span className="clip-footer-right">
          <span>{tr(`${items.length} 条`, `${items.length} items`)}</span>
          <button
            type="button"
            className="clip-footer-clear-btn"
            onClick={() => { void clearHistory(); }}
          >
            {tr("清空未置顶", "Clear Unpinned")}
          </button>
        </span>
      </footer>
    </div>
  );
}
