import type { ReactNode } from "react";
import { ActionCapsule, Button } from "../../packages/ui/index.js";
import { ShortcutKeys } from "../shared/ShortcutKeys";
import { ExtensionActionMenu, type ExtensionActionItem, type ExtensionActionMenuOptions } from "./ExtensionActionMenu";
import "./extension-actions.css";

export type { ExtensionActionItem } from "./ExtensionActionMenu";

function ActionButton({ action }: { action: ExtensionActionItem }) {
  return (
    <Button variant="capsule" title={action.title} disabled={action.disabled} onClick={action.onSelect}>
      <span className="extension-action-label">{action.title}</span>
      {action.keys && <ShortcutKeys keys={action.keys} aria-hidden />}
    </Button>
  );
}

export function ExtensionActionBar({ leading, primary, secondary, status, menu }: {
  leading?: ReactNode;
  primary?: ExtensionActionItem;
  secondary?: ExtensionActionItem;
  status?: ReactNode;
  menu?: ExtensionActionMenuOptions;
}) {
  const hasMenu = menu?.groups.some((group) => group.actions.length);
  return (
    <footer className="extension-action-bar">
      {leading && <div className="extension-action-leading">{leading}</div>}
      {status && <div className="extension-action-status">{status}</div>}
      {(primary || secondary || hasMenu) && (
        <div className="extension-action-controls">
          <ActionCapsule className="extension-action-rail">
            {secondary && <ActionButton action={secondary} />}
            {primary && <ActionButton action={primary} />}
            {menu && hasMenu && <ExtensionActionMenu menu={menu} />}
          </ActionCapsule>
        </div>
      )}
    </footer>
  );
}
