const buttons = ':scope > button.keyline-button[data-variant="capsule"]';
const selectedButton = buttons + ':is([aria-pressed="true"], [aria-selected="true"]):not(:disabled)';
const geometryProperties = ["x", "y", "width", "height"];

function buttonGeometry(button) {
  return {
    x: button.offsetLeft,
    y: button.offsetTop,
    width: button.offsetWidth,
    height: button.offsetHeight,
  };
}

function sameGeometry(first, second) {
  return geometryProperties.every((key) => first[key] === second[key]);
}

export function attachSegmentedCapsule(group) {
  let positioned;

  function align(allowSliding) {
    const button = group.querySelector(selectedButton);
    if (button?.offsetParent !== group || !button.offsetWidth) {
      delete group.dataset.keylineIndicator;
      positioned = undefined;
      return;
    }
    // Offset coordinates stay local even when the enclosing panel animates its scale.
    const geometry = buttonGeometry(button);
    if (positioned?.button === button && sameGeometry(positioned.geometry, geometry)) return;
    const sliding = allowSliding && positioned && positioned.button !== button
      && positioned.button.offsetParent === group
      && sameGeometry(buttonGeometry(positioned.button), positioned.geometry);
    group.dataset.keylineIndicator = sliding ? "sliding" : "positioned";
    for (const key of geometryProperties) {
      group.style.setProperty(`--keyline-capsule-indicator-${key}`, `${geometry[key]}px`);
    }
    positioned = { button, geometry };
  }

  const resize = new ResizeObserver(() => align(false));
  function observeSizes() {
    resize.disconnect();
    resize.observe(group);
    for (const button of group.querySelectorAll(buttons)) resize.observe(button);
  }
  const mutations = new MutationObserver((changes) => {
    const replacedButtons = changes.some(({ type, target, attributeName }) =>
      (type === "childList" && target === group) || (attributeName === "data-variant" && target.parentNode === group),
    );
    if (replacedButtons) observeSizes();
    align(!replacedButtons);
  });
  mutations.observe(group, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["aria-pressed", "aria-selected", "disabled", "data-variant"],
  });
  observeSizes();
  align(false);

  return () => {
    mutations.disconnect();
    resize.disconnect();
    delete group.dataset.keylineIndicator;
    for (const key of geometryProperties) group.style.removeProperty(`--keyline-capsule-indicator-${key}`);
  };
}
