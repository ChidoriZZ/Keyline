type Placement = {
  glass: HTMLDivElement;
  top: number;
  height: number;
};
type MotionSource = "pointer" | "keyboard";

const response = 0.05; // Critically damped response in inverse milliseconds.

export function createSelectionGlass() {
  let position: Placement | undefined;
  let displayedTop = 0;
  let velocity = 0;
  let lastFrame = 0;
  let frame: number | null = null;

  function draw(glass: HTMLDivElement, top: number) {
    displayedTop = top;
    glass.style.transform = `translateY(${top}px)`;
  }

  function stop() {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    velocity = 0;
    if (position) {
      draw(position.glass, position.top);
      position.glass.removeAttribute("data-sliding");
    }
  }

  function tick(time: number) {
    frame = null;
    if (!position) return;
    const { glass, top, height } = position;
    // Limit catch-up after a long stall, so one frame can't swallow the entire slide.
    const elapsed = Math.min(32, Math.max(0, time - lastFrame));
    lastFrame = time;
    const offset = displayedTop - top;
    const travel = (velocity + response * offset) * elapsed;
    const decay = Math.exp(-response * elapsed);
    const remaining = (offset + travel) * decay;
    velocity = (velocity - response * travel) * decay;
    const settled = offset * remaining <= 0 || (Math.abs(remaining) < 0.55 && Math.abs(velocity) < 0.025);
    const advance = (settled ? 0 : remaining) - offset;
    const maxAdvance = height * 0.8;
    if (Math.abs(advance) > maxAdvance) {
      // Keep consecutive painted positions overlapping even when the pointer skips several rows.
      const step = Math.sign(advance) * maxAdvance;
      velocity = step / elapsed;
      draw(glass, displayedTop + step);
    } else if (settled) {
      stop();
      return;
    } else {
      draw(glass, top + remaining);
    }
    frame = requestAnimationFrame(tick);
  }

  function place(glass: HTMLDivElement, top: number, height: number, source?: MotionSource) {
    const previous = position?.glass === glass ? position : undefined;
    if (previous?.top === top && previous.height === height) return;
    position = { glass, top, height };
    if (previous?.height !== height) glass.style.height = `${height}px`;
    if (!previous) glass.setAttribute("data-positioned", "");
    if (!source || !previous) {
      stop();
      return;
    }
    const distance = top - displayedTop;
    if (source === "pointer" && distance * velocity < 0) {
      // Turn in place. Carry some speed into the new direction, bounded so it can still settle at the row.
      velocity = Math.sign(distance) * Math.min(Math.abs(velocity) / 3, response * Math.abs(distance));
    }
    if (frame !== null) return;
    lastFrame = performance.now();
    glass.setAttribute("data-sliding", "");
    frame = requestAnimationFrame(tick);
  }

  return {
    place,
    stop,
    reset() {
      stop();
      position?.glass.removeAttribute("data-positioned");
      position = undefined;
    },
  };
}
