import { invoke } from "@tauri-apps/api/core";

export function createExtensionSession() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function closeExtensionSession(session: string) {
  return invoke<void>("close_raycast_view", { session });
}
