import "./shortcut-keys.css";

interface ShortcutKeysProps {
  keys: readonly string[];
  "aria-hidden"?: boolean;
}

export function ShortcutKeys({ keys, "aria-hidden": ariaHidden }: ShortcutKeysProps) {
  return (
    <span className="shortcut-keys" aria-hidden={ariaHidden}>
      {keys.map((key, index) => <kbd key={`${index}:${key}`}>{key}</kbd>)}
    </span>
  );
}
