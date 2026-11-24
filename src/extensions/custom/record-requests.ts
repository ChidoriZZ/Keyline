import { invoke } from "@tauri-apps/api/core";
import type { StoredRecord } from "../../../packages/sdk/index.js";

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_METADATA_BYTES = 512 * 1024;
const MAX_ATTACHMENT_BYTES = 96 * 1024 * 1024;

function isRecordId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function isAttachmentKey(value: unknown): value is string {
  return typeof value === "string" && KEY_PATTERN.test(value);
}

function cleanMetadata(value: unknown): unknown {
  const json = JSON.stringify(value);
  if (json === undefined || json.length > MAX_METADATA_BYTES || new TextEncoder().encode(json).byteLength > MAX_METADATA_BYTES) {
    throw new Error("扩展记录的元数据必须是 512 KiB 以内的 JSON。");
  }
  return JSON.parse(json);
}

export function createRecordBridge(extensionId: string) {
  const pending = new Map<string, unknown>();
  const abort = (recordId: string) => invoke<void>("extension_view_record_abort", { extensionId, recordId });

  async function request(method: string, args: unknown, isCurrent: () => boolean) {
    const invalid = () => new Error("扩展记录请求无效。");
    if (method === "records.list") {
      return invoke<StoredRecord[]>("extension_view_record_list", { extensionId });
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) throw invalid();
    const { recordId, key, data, metadata } = args as Record<string, unknown>;
    if (method === "records.begin") {
      const snapshot = cleanMetadata(metadata);
      const id = await invoke<string>("extension_view_record_begin", { extensionId });
      if (!isRecordId(id)) throw new Error("扩展记录 ID 无效。");
      if (!isCurrent()) {
        await abort(id).catch(() => {});
        return;
      }
      pending.set(id, snapshot);
      return id;
    }
    if (!isRecordId(recordId)) throw invalid();
    const identifiers = { extensionId, recordId };
    switch (method) {
      case "records.write": {
        if (!pending.has(recordId) || !isAttachmentKey(key) || !(data instanceof Blob) || data.size > MAX_ATTACHMENT_BYTES) {
          throw invalid();
        }
        const bytes = await data.arrayBuffer();
        if (!pending.has(recordId) || !isCurrent()) return;
        return invoke<void>("extension_view_record_write", bytes, {
          headers: {
            "Keyline-Extension-Id": extensionId,
            "Keyline-Record-Id": recordId,
            "Keyline-Record-Key": key,
          },
        });
      }
      case "records.commit":
        if (!pending.has(recordId)) throw invalid();
        await invoke<void>("extension_view_record_commit", { ...identifiers, metadata: pending.get(recordId) });
        pending.delete(recordId);
        return;
      case "records.abort":
        if (!pending.has(recordId)) return;
        await abort(recordId);
        pending.delete(recordId);
        return;
      case "records.read": {
        if (!isAttachmentKey(key)) throw invalid();
        const bytes = await invoke<ArrayBuffer>("extension_view_record_read", { ...identifiers, key });
        if (!(bytes instanceof ArrayBuffer) || bytes.byteLength > MAX_ATTACHMENT_BYTES) {
          throw new Error("扩展记录附件无效。");
        }
        return bytes;
      }
      case "records.delete":
        return invoke<void>("extension_view_record_delete", identifiers);
      default:
        throw invalid();
    }
  }

  function dispose() {
    for (const id of pending.keys()) void abort(id).catch(() => {});
    pending.clear();
  }

  return { request, dispose };
}
