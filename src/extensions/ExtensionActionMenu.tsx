import { useEffect, useEffectEvent, useRef, type ReactNode, type RefObject } from "react";
import { Button, Menu, type MenuAction } from "../../packages/ui/index.js";
import { ShortcutKeys } from "../shared/ShortcutKeys";
import "./extension-actions.css";

export interface ExtensionActionItem extends Omit<MenuAction, "shortcut"> {
  keys?: readonly string[];
}

export interface ExtensionActionMenuOptions {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: readonly { label?: string; actions: readonly ExtensionActionItem[] }[];
  disabled?: boolean;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}

export function ExtensionActionMenu({
  menu, placement = "up", label = "Actions", align = "end", icon,
  keyboardShortcut = placement === "up",
}: {
  menu: ExtensionActionMenuOptions;
  placement?: "up" | "down";
  label?: string;
  align?: "start" | "end";
  icon?: ReactNode;
  keyboardShortcut?: boolean;
}) {
  const ownTrigger = useRef<HTMLButtonElement>(null);
  const trigger = menu.triggerRef ?? ownTrigger;
  const hasActions = menu.groups.some((group) => group.actions.length > 0);
  const mac = navigator.platform.startsWith("Mac");

  const handleShortcut = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey
        || !(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
        || event.key.toLowerCase() !== "k" || !hasActions || menu.disabled) return;
    event.preventDefault();
    if (event.repeat) return;
    menu.onOpenChange(!menu.open);
    if (menu.open) trigger.current?.focus({ preventScroll: true });
  });

  useEffect(() => {
    if (!keyboardShortcut) return;
    const keyDown = (event: globalThis.KeyboardEvent) => handleShortcut(event);
    window.addEventListener("keydown", keyDown);
    return () => window.removeEventListener("keydown", keyDown);
  }, [keyboardShortcut]);

  if (!hasActions) return null;
  return (
    <Menu open={menu.open} onOpenChange={menu.onOpenChange} disabled={menu.disabled} triggerRef={trigger}
      label={keyboardShortcut ? "扩展操作" : label} placement={placement} align={align}
      className="extension-action-menu-anchor" contentClassName="extension-action-menu-surface"
      groups={menu.groups.map((group) => ({
        label: group.label,
        actions: group.actions.map(({ keys, ...action }) => ({
          ...action,
          shortcut: keys && <ShortcutKeys keys={keys} aria-hidden />,
        })),
      }))}
      renderAnchor={(props) => (
        <Button {...props} variant={placement === "up" ? "capsule" : "glass"}
          aria-keyshortcuts={keyboardShortcut ? (mac ? "Meta+K" : "Control+K") : undefined}>
          {icon}
          {label}
          {keyboardShortcut && <ShortcutKeys keys={[mac ? "⌘" : "Ctrl", "K"]} aria-hidden />}
          {placement === "down" && <svg aria-hidden="true" width="10" height="10" viewBox="0 0 10 10" fill="none">
            <path d="M2 4l3 3 3-3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>}
        </Button>
      )} />
  );
}
