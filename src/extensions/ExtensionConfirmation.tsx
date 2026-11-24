import { useId } from "react";
import "./extension-actions.css";

export function ExtensionConfirmation({ title, message, confirmLabel, busy, onConfirm, onCancel }: {
  title: string;
  message?: string;
  confirmLabel: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const titleId = useId();
  const messageId = useId();

  return (
    <div className="extension-confirmation-backdrop">
      <section className="extension-confirmation" role="alertdialog" aria-modal="true" aria-labelledby={titleId}
        aria-describedby={message ? messageId : undefined} onKeyDown={(event) => {
          if (event.key !== "Tab") return;
          const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
          if (!buttons.length) return;
          event.preventDefault();
          const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const step = event.shiftKey ? -1 : 1;
          buttons[index < 0 ? 0 : (index + step + buttons.length) % buttons.length].focus();
        }}>
        <h2 id={titleId}>{title}</h2>
        {message && <p id={messageId}>{message}</p>}
        <div className="extension-confirmation-actions">
          <button type="button" autoFocus disabled={busy} onClick={onCancel}>取消</button>
          <button type="button" className="extension-confirmation-destructive" disabled={busy} onClick={onConfirm}>{confirmLabel}</button>
        </div>
      </section>
    </div>
  );
}
