import { createElement, useId, useLayoutEffect, useRef } from "react";
import { attachTooltip } from "./tooltip.js";

export function Tooltip({ content, renderAnchor, placement = "down", className }) {
  const root = useRef(null);
  const id = useId();

  useLayoutEffect(() => attachTooltip(root.current), []);

  return createElement(
    "span",
    {
      ref: root,
      className: className ? `keyline-tooltip-anchor ${className}` : "keyline-tooltip-anchor",
      "data-placement": placement,
    },
    renderAnchor({ "aria-describedby": id }),
    createElement("span", { id, className: "keyline-tooltip", role: "tooltip" }, content),
  );
}
