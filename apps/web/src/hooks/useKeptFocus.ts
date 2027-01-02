import { useRef } from "react";

/**
 * A ref for a row that is another element once it can be opened. The focus stays on the row then,
 * instead of going to a neighbour.
 */
export function useKeptFocus() {
  const hadFocus = useRef(false);
  return (element: HTMLElement | null) => {
    if (element === null) return;
    if (hadFocus.current) element.focus({ preventScroll: true });
    hadFocus.current = false;
    return () => {
      hadFocus.current = element.ownerDocument.activeElement === element;
    };
  };
}
