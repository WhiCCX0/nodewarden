import type { RefObject } from 'preact';
import { useCallback, useEffect, useState } from 'preact/hooks';

export interface UseDismissiblePopoverOptions {
  open: boolean;
  onClose: () => void;
  containerRefs: Array<RefObject<HTMLElement | null>>;
  restoreFocusRef?: RefObject<HTMLElement | null>;
}

/**
 * Shared dismissible popover hook:
 * - Closes on outside pointerdown (outside all containerRefs).
 * - Closes on Escape, prevents propagation, and restores focus to restoreFocusRef.
 */
export function useDismissiblePopover(options: UseDismissiblePopoverOptions): void {
  const { open, onClose, containerRefs, restoreFocusRef } = options;

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (!target) return;
      const isInside = containerRefs.some((ref) => ref.current && ref.current.contains(target));
      if (!isInside) {
        onClose();
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      const focusTarget = restoreFocusRef?.current;
      if (focusTarget && focusTarget.isConnected) {
        focusTarget.focus();
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, onClose, containerRefs, restoreFocusRef]);
}

export interface UseDismissibleTooltipOptions {
  wrapRef: RefObject<HTMLElement | null>;
}

export interface UseDismissibleTooltipResult {
  open: boolean;
  dismissed: boolean;
  toggle: () => void;
  close: () => void;
}

/**
 * Shared WCAG 2.2 SC 1.4.13 (SCR39) tooltip helper:
 * - Keeps hover/focus tooltips hoverable and persistent.
 * - Dismisses via Escape without moving focus away from the trigger,
 *   even while :hover or :focus-within still matches.
 * - Clears dismissed state when pointer or focus leaves, or trigger is clicked.
 */
export function useDismissibleTooltip(options: UseDismissibleTooltipOptions): UseDismissibleTooltipResult {
  const { wrapRef } = options;
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  const active = open || hovered || focused;

  useEffect(() => {
    const node = wrapRef.current;
    if (!node) return;

    const handleMouseEnter = () => setHovered(true);
    const handleMouseLeave = () => {
      setHovered(false);
      setDismissed(false);
    };
    const handleFocusIn = () => setFocused(true);
    const handleFocusOut = (event: FocusEvent) => {
      const related = event.relatedTarget as Node | null;
      if (related && node.contains(related)) return;
      setFocused(false);
      setDismissed(false);
    };

    node.addEventListener('mouseenter', handleMouseEnter);
    node.addEventListener('mouseleave', handleMouseLeave);
    node.addEventListener('focusin', handleFocusIn);
    node.addEventListener('focusout', handleFocusOut);
    return () => {
      node.removeEventListener('mouseenter', handleMouseEnter);
      node.removeEventListener('mouseleave', handleMouseLeave);
      node.removeEventListener('focusin', handleFocusIn);
      node.removeEventListener('focusout', handleFocusOut);
    };
  }, [wrapRef]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && wrapRef.current && !wrapRef.current.contains(target)) {
        setOpen(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [open, wrapRef]);

  useEffect(() => {
    if (!active) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const node = wrapRef.current;
      const isShowing =
        open ||
        hovered ||
        focused ||
        Boolean(node && (node.matches(':hover') || node.matches(':focus-within')));
      if (!isShowing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      setDismissed(true);
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [active, open, hovered, focused, wrapRef]);

  const toggle = useCallback(() => {
    setDismissed(false);
    setOpen((current) => !current);
  }, []);

  const close = useCallback(() => {
    setOpen(false);
  }, []);

  return {
    open,
    dismissed,
    toggle,
    close,
  };
}
