import { useLayoutEffect, useRef } from "react";
import { ExtensionViewHeader } from "../extensions/ExtensionViewHeader";
import { AgentGlyph } from "./AgentGlyph";
import "./agent-loading.css";

export function AgentLoading({ label }: { label: string }) {
  return <div className="agent-loading" role="status">
    <span className="agent-loading-mark" aria-hidden="true"><AgentGlyph size={22} /></span>
    <span>{label}</span>
  </div>;
}

export function AgentOpening({ onBack }: { onBack(): void }) {
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => panel.current?.focus({ preventScroll: true }), []);
  return <main className="launcher agent-view agent-opening" ref={panel} tabIndex={-1} onKeyDown={(event) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (!event.repeat) onBack();
  }}>
    <ExtensionViewHeader title="Agent" onBack={onBack} />
    <AgentLoading label="正在打开 Agent…" />
  </main>;
}
