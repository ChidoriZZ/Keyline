const item = "button.keyline-selection-list-item";
const items = `:scope > ${item}, :scope > .keyline-selection-list-group > ${item}`;

export function attachSelectionList(list) {
  function moveSelection(event) {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;

    const enabled = Array.from(list.querySelectorAll(items))
      .filter((button) => !button.matches(":disabled") && button.getClientRects().length > 0);
    const current = enabled.indexOf(event.target);
    if (current < 0) return;

    event.preventDefault();
    const delta = event.key === "ArrowUp" ? -1 : 1;
    const next = event.key === "Home" ? enabled[0]
      : event.key === "End" ? enabled.at(-1)
        : enabled[current + delta];
    if (!next || next === event.target) return;
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: "nearest", inline: "nearest" });
    next.click();
  }

  list.addEventListener("keydown", moveSelection);
  return () => list.removeEventListener("keydown", moveSelection);
}
