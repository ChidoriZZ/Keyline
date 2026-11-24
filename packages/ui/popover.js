import { createElement, useEffect, useLayoutEffect, useRef } from "react";

export function Popover({
  open,
  anchor,
  children,
  onDismiss,
  placement = "down",
  align = "start",
  className,
  contentClassName,
}) {
  const root = useRef(null);
  const surface = useRef(null);

  useLayoutEffect(() => {
    // The DOM attribute works in both React 18 and React 19.
    surface.current?.toggleAttribute("inert", !open);
  }, [open]);

  useEffect(() => {
    const element = root.current;
    if (!element || !open || !onDismiss) return;
    const document = element.ownerDocument;
    function dismissOutside(event) {
      if (!event.composedPath().includes(element)) onDismiss("outside");
    }
    document.addEventListener("pointerdown", dismissOutside, true);
    return () => document.removeEventListener("pointerdown", dismissOutside, true);
  }, [open, onDismiss]);

  function dismissOnEscape(event) {
    if (
      !open || !onDismiss || event.key !== "Escape" || event.defaultPrevented
      || event.repeat || event.nativeEvent.isComposing || event.keyCode === 229
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
      || !event.currentTarget.contains(event.target)
    ) return;
    event.preventDefault();
    event.stopPropagation();
    onDismiss("escape");
  }

  return createElement("div", {
    ref: root,
    className: className ? `keyline-popover-anchor ${className}` : "keyline-popover-anchor",
    "data-placement": placement,
    "data-align": align,
    onKeyDown: dismissOnEscape,
  }, anchor, createElement("div", {
    ref: surface,
    className: contentClassName ? `keyline-popover ${contentClassName}` : "keyline-popover",
    "data-open": String(open),
    "aria-hidden": !open || undefined,
  }, children));
}
