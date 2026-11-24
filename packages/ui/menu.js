import { createElement, useId, useLayoutEffect, useRef } from "react";
import { Popover } from "./popover.js";

function enabledItems(surface) {
  return Array.from(surface?.querySelectorAll('[role="menuitem"]:not(:disabled)') ?? []);
}

export function Menu({
  open, onOpenChange, groups, label, renderAnchor, placement = "down", align = "start",
  className, contentClassName, disabled = false, restoreFocus, triggerRef,
}) {
  const ownTrigger = useRef(null);
  const trigger = triggerRef ?? ownTrigger;
  const surface = useRef(null);
  const openingFocus = useRef("first");
  const id = useId();
  const availableGroups = groups.filter((group) => group.actions.length);
  const shown = open && availableGroups.length > 0;

  function close(restore) {
    onOpenChange(false);
    if (!restore) return;
    if (restoreFocus) restoreFocus();
    else trigger.current?.focus({ preventScroll: true });
  }

  function focusEdge(edge) {
    const items = enabledItems(surface.current);
    const item = edge === "last" ? items.at(-1) : items[0];
    (item ?? surface.current)?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    if (!shown) return;
    focusEdge(openingFocus.current);
    openingFocus.current = "first";
  }, [shown]);

  function handleTriggerKeys(event) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229
      || !["ArrowDown", "ArrowUp"].includes(event.key) || disabled || !availableGroups.length) return;
    event.preventDefault();
    const edge = event.key === "ArrowUp" ? "last" : "first";
    if (shown) focusEdge(edge);
    else {
      openingFocus.current = edge;
      onOpenChange(true);
    }
  }

  function navigate(event) {
    if (!shown || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.repeat && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      if (!event.repeat) close(true);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = enabledItems(surface.current);
    if (!items.length) return;

    const current = items.indexOf(document.activeElement);
    if (event.key === "Home" || event.key === "End" || current === -1) {
      focusEdge(event.key === "End" || event.key === "ArrowUp" ? "last" : "first");
      return;
    }
    const step = event.key === "ArrowUp" ? -1 : 1;
    items[(current + step + items.length) % items.length].focus();
  }

  const anchor = renderAnchor({
    ref: trigger,
    type: "button",
    disabled: disabled || availableGroups.length === 0,
    "aria-haspopup": "menu",
    "aria-expanded": shown,
    "aria-controls": shown ? id : undefined,
    onClick: () => {
      if (shown) close(true);
      else {
        openingFocus.current = "first";
        onOpenChange(true);
      }
    },
    onKeyDown: handleTriggerKeys,
  });

  const menuGroups = availableGroups.map((group, groupIndex) => {
    const heading = group.label && createElement("div", {
      className: "keyline-menu-group-label",
      title: group.label,
      "aria-hidden": true,
    }, group.label);

    const items = group.actions.map((action, itemIndex) => createElement("button", {
      key: itemIndex,
      type: "button",
      role: "menuitem",
      tabIndex: -1,
      className: action.className ? `keyline-menu-item ${action.className}` : "keyline-menu-item",
      disabled: action.disabled || disabled,
      "data-destructive": action.destructive || undefined,
      onClick: () => {
        if (!shown) return;
        close(true);
        action.onSelect();
      },
    }, action.icon, createElement("span", { className: "keyline-menu-item-title" }, action.title), action.shortcut));

    return createElement("div", {
      key: groupIndex,
      className: "keyline-menu-group",
      role: "group",
      "aria-label": group.label,
    }, heading, items);
  });

  return createElement(Popover, {
    open: shown,
    anchor,
    onDismiss: (reason) => close(reason === "escape"),
    placement,
    align,
    className,
    contentClassName: contentClassName ? `keyline-menu-popover ${contentClassName}` : "keyline-menu-popover",
  }, createElement("div", {
    id,
    ref: surface,
    className: "keyline-menu",
    role: "menu",
    "aria-label": label,
    tabIndex: -1,
    onKeyDown: navigate,
  }, menuGroups));
}
