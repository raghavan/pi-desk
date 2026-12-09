import { useEffect, useRef } from "react";

/**
 * Closes a menu or panel on Esc and on a press of the mouse anywhere outside it,
 * for as long as it is `open`. `isInside` says what counts as the menu itself
 * (the panel, and the button that opens it).
 *
 * Esc is taken before the window's own keys see it, so closing a menu does
 * not also stop Pi's run.
 */
export function useDismiss(open: boolean, onClose: () => void, isInside: (target: Element) => boolean): void {
  const latest = useRef({ onClose, isInside });
  latest.current = { onClose, isInside };
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || !latest.current.isInside(event.target)) latest.current.onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.stopPropagation();
      event.preventDefault();
      latest.current.onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);
}
