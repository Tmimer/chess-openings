import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

/**
 * Behaviour of a panel that opens above the page's content (not a modal): it scrolls itself into view, because
 * the button that opens it sits in the sticky header, and it closes on Escape.
 */
export function useInlinePanel<T extends HTMLElement>(onClose: () => void): RefObject<T | null> {
  const ref = useRef<T | null>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    ref.current?.scrollIntoView?.({ block: 'start' });
    const onKey = (e: KeyboardEvent) => {
      // A dialog on top of the panel gets the key first.
      if (e.key !== 'Escape' || document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      onCloseRef.current();
    };
    // Capture: before the board's own Escape shortcut, which ignores keys that were handled already.
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  return ref;
}
