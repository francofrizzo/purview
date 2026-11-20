import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

/**
 * A popover drawn at the document root and pinned under its anchor with
 * fixed positioning, so no ancestor's overflow can hide it — the top bar's
 * facts line clips (and fades) whatever does not fit, popovers included.
 * Closes on a press outside it and its anchor, on Escape, on resize, and on
 * a scroll that moves its anchor (a fixed panel would otherwise drift away
 * from it).
 */
export function FloatingPanel({
  anchorRef,
  onClose,
  label,
  className = "",
  children,
}: {
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  label: string;
  className?: string;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  // Measured before paint: under the anchor, kept 8px inside the window;
  // above it when there is no room below (a bar pinned to the bottom).
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const r = anchor.getBoundingClientRect();
    const width = panelRef.current?.offsetWidth ?? 0;
    const height = panelRef.current?.offsetHeight ?? 0;
    const below = r.bottom + 6;
    const top = below + height > window.innerHeight - 8 && r.top - height - 6 >= 8 ? r.top - height - 6 : below;
    setPos({ top, left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)) });
  }, [anchorRef]);

  useEffect(() => {
    const inside = (t: EventTarget | null) =>
      t instanceof Node && (anchorRef.current?.contains(t) || panelRef.current?.contains(t));
    const onDown = (e: MouseEvent) => {
      if (!inside(e.target)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    // Only a scroll that moves the anchor: one that left it in place (a
    // scroll that was already landing when the panel opened) keeps it.
    const at = anchorRef.current?.getBoundingClientRect();
    const onScroll = (e: Event) => {
      if (inside(e.target)) return;
      const now = anchorRef.current?.getBoundingClientRect();
      if (!at || !now || Math.abs(now.top - at.top) > 1 || Math.abs(now.left - at.left) > 1) onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onClose);
    };
  }, [anchorRef, onClose]);

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={label}
      className={`surface fixed z-50 rounded-md elev-2 ${className}`}
      style={{ top: pos?.top ?? 0, left: pos?.left ?? 0, visibility: pos ? "visible" : "hidden" }}
    >
      {children}
    </div>,
    document.body,
  );
}
