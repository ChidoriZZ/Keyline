import { invoke } from "@tauri-apps/api/core";
import { useEffect, type ReactNode } from "react";
import "./settings.css";

export function ManagementWindow({ sidebar, children }: {
  sidebar: ReactNode;
  children: ReactNode;
}) {
  useEffect(() => {
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.repeat || event.defaultPrevented
        || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      void invoke("dismiss_settings");
    }
    window.addEventListener("keydown", dismissOnEscape);
    return () => window.removeEventListener("keydown", dismissOnEscape);
  }, []);

  return (
    <main className="settings-shell">
      <div className="settings-title-drag" data-tauri-drag-region aria-hidden="true" />
      {sidebar}
      <div className="settings-content">{children}</div>
    </main>
  );
}
