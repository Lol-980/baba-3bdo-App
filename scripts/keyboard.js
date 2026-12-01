(() => {
  if (!matchMedia("(any-pointer: coarse)").matches) return;

  const viewport = window.visualViewport;
  const root = document.documentElement;
  const textTypes = new Set(["email", "number", "password", "search", "tel", "text", "url"]);
  const fieldGap = 12;
  let frame;

  function updateKeyboardLayout() {
    frame = undefined;
    const field = document.activeElement;
    const typing = !field?.readOnly && !field?.disabled && (
      field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement && textTypes.has(field.type)
    );
    const top = viewport?.offsetTop ?? 0;
    const height = viewport?.height ?? window.innerHeight;
    const bottom = top + height;
    const normalScale = Math.abs((viewport?.scale ?? 1) - 1) < 0.01;
    const overlap = window.innerHeight - bottom;
    const overlay = normalScale && (typing || root.hasAttribute("data-keyboard-overlay")) && overlap > 48;
    root.toggleAttribute("data-keyboard-overlay", overlay);
    if (overlay) {
      root.style.setProperty("--keyboard-overlap", `${overlap}px`);
      root.style.setProperty("--keyboard-visible-height", `${Math.max(height - fieldGap * 2, 1)}px`);
    } else {
      root.style.removeProperty("--keyboard-overlap");
      root.style.removeProperty("--keyboard-visible-height");
    }
    if (!typing || !normalScale) return;

    const dialog = field.closest("dialog");
    const dialogRect = dialog?.getBoundingClientRect();
    const upperEdge = Math.max(top, dialogRect?.top ?? top) + fieldGap;
    const lowerEdge = Math.min(bottom, dialogRect?.bottom ?? bottom) - fieldGap;
    const fieldRect = field.getBoundingClientRect();
    const delta = fieldRect.bottom > lowerEdge ? fieldRect.bottom - lowerEdge : Math.min(0, fieldRect.top - upperEdge);
    if (delta) (dialog || window).scrollBy({ top: delta, behavior: "instant" });
  }

  function scheduleKeyboardLayout() {
    if (frame === undefined) frame = requestAnimationFrame(updateKeyboardLayout);
  }

  document.addEventListener("focusin", scheduleKeyboardLayout);
  document.addEventListener("focusout", scheduleKeyboardLayout);
  window.addEventListener("resize", scheduleKeyboardLayout);
  viewport?.addEventListener("resize", scheduleKeyboardLayout);
})();
