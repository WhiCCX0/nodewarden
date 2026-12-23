import { createPortal } from 'preact/compat';
import { useEffect, useMemo, useRef } from 'preact/hooks';
import type { ComponentChildren, RefObject } from 'preact';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

let modalIdCounter = 0;
const activeDialogStack: symbol[] = [];

export function getFocusableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((element) => {
    if (element.hasAttribute('disabled') || element.getAttribute('aria-hidden') === 'true') return false;
    if (element.closest('[inert]')) return false;
    return !!(element.offsetWidth || element.offsetHeight || element.getClientRects().length);
  });
}

function setRootInert(inert: boolean) {
  if (typeof document === 'undefined') return;
  const root = document.getElementById('root');
  if (!root) return;
  if (inert) {
    (root as HTMLElement & { inert: boolean }).inert = true;
    root.setAttribute('inert', '');
    root.setAttribute('aria-hidden', 'true');
    return;
  }
  (root as HTMLElement & { inert: boolean }).inert = false;
  root.removeAttribute('inert');
  root.removeAttribute('aria-hidden');
}

function incrementDialogBodyLock() {
  if (typeof document === 'undefined') return;
  const body = document.body;
  const nextCount = Number(body.dataset.dialogCount || '0') + 1;
  body.dataset.dialogCount = String(nextCount);
  body.classList.add('dialog-open');
  setRootInert(true);
}

function decrementDialogBodyLock() {
  if (typeof document === 'undefined') return;
  const body = document.body;
  const nextCount = Math.max(0, Number(body.dataset.dialogCount || '0') - 1);
  if (nextCount === 0) {
    delete body.dataset.dialogCount;
    body.classList.remove('dialog-open');
    setRootInert(false);
    return;
  }
  body.dataset.dialogCount = String(nextCount);
}

function isTopDialog(token: symbol): boolean {
  return activeDialogStack.length > 0 && activeDialogStack[activeDialogStack.length - 1] === token;
}

function removeDialogToken(token: symbol) {
  const index = activeDialogStack.lastIndexOf(token);
  if (index >= 0) activeDialogStack.splice(index, 1);
}

function canRestoreFocusTo(element: HTMLElement | null): element is HTMLElement {
  if (!element || typeof document === 'undefined') return false;
  if (!document.contains(element)) return false;
  if (element.hasAttribute('disabled') || element.getAttribute('aria-hidden') === 'true') return false;
  if (element.closest('[inert]')) return false;
  return true;
}

export interface DialogLifecycleOptions {
  containerRef?: RefObject<HTMLElement | null>;
  onClose?: (() => void) | null;
  dismissible?: boolean;
  initialFocus?: () => HTMLElement | null;
  restoreFocus?: boolean;
  restoreFocusFallback?: () => HTMLElement | null;
}

export function useDialogLifecycle(
  active: boolean,
  onCancelOrOptions?: (() => void) | null | DialogLifecycleOptions
) {
  const options: DialogLifecycleOptions = typeof onCancelOrOptions === 'function' || onCancelOrOptions == null
    ? { onClose: onCancelOrOptions ?? null, dismissible: !!onCancelOrOptions }
    : onCancelOrOptions;

  const containerRef = options.containerRef;
  const restoreFocus = options.restoreFocus !== false;
  const onCloseRef = useRef<(() => void) | null>(options.onClose ?? null);
  const dismissibleRef = useRef<boolean>(options.dismissible ?? !!options.onClose);
  const initialFocusRef = useRef<(() => HTMLElement | null) | undefined>(options.initialFocus);
  const restoreFocusFallbackRef = useRef<(() => HTMLElement | null) | undefined>(options.restoreFocusFallback);

  onCloseRef.current = options.onClose ?? null;
  dismissibleRef.current = options.dismissible ?? !!options.onClose;
  initialFocusRef.current = options.initialFocus;
  restoreFocusFallbackRef.current = options.restoreFocusFallback;

  useEffect(() => {
    if (!active || typeof document === 'undefined' || typeof window === 'undefined') return;

    const dialogToken = Symbol('dialog');
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    activeDialogStack.push(dialogToken);
    incrementDialogBodyLock();

    const focusInitialElement = () => {
      if (!isTopDialog(dialogToken)) return;
      const container = containerRef?.current;
      if (!container) return;
      const customTarget = initialFocusRef.current?.() ?? null;
      if (customTarget && container.contains(customTarget) && !customTarget.hasAttribute('disabled')) {
        customTarget.focus({ preventScroll: true });
        return;
      }
      const focusable = getFocusableElements(container);
      const target = focusable[0] || container;
      target.focus({ preventScroll: true });
    };

    const frameId = window.requestAnimationFrame(focusInitialElement);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isTopDialog(dialogToken)) return;

      if (event.key === 'Escape') {
        if (!dismissibleRef.current || !onCloseRef.current) return;
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (event.key !== 'Tab') return;
      const container = containerRef?.current;
      if (!container) return;

      const focusable = getFocusableElements(container);
      if (focusable.length === 0) {
        event.preventDefault();
        container.focus({ preventScroll: true });
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const activeElement = document.activeElement;
      if (event.shiftKey) {
        if (activeElement === first || activeElement === container || !container.contains(activeElement)) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        }
        return;
      }
      if (activeElement === last || activeElement === container || !container.contains(activeElement)) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };

    const handleFocusIn = (event: FocusEvent) => {
      if (!isTopDialog(dialogToken)) return;
      const container = containerRef?.current;
      if (!container) return;
      const target = event.target as Node | null;
      if (target && container.contains(target)) return;
      const focusable = getFocusableElements(container);
      (focusable[0] || container).focus({ preventScroll: true });
    };

    window.addEventListener('keydown', handleKeyDown);
    document.addEventListener('focusin', handleFocusIn);

    return () => {
      window.cancelAnimationFrame(frameId);
      window.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('focusin', handleFocusIn);
      removeDialogToken(dialogToken);
      decrementDialogBodyLock();

      if (!restoreFocus) return;
      const fallback = restoreFocusFallbackRef.current?.() ?? null;
      const restoreTarget = canRestoreFocusTo(previouslyFocused)
        ? previouslyFocused
        : canRestoreFocusTo(fallback)
          ? fallback
          : null;
      if (restoreTarget) {
        restoreTarget.focus({ preventScroll: true });
      }
    };
  }, [active, containerRef, restoreFocus]);
}

export interface ModalDialogRenderIds {
  titleId: string;
  descriptionId: string;
}

export interface ModalDialogProps {
  open: boolean;
  onClose?: (() => void) | null;
  dismissible?: boolean;
  role?: 'dialog' | 'alertdialog';
  titleId?: string;
  describedBy?: string;
  maskBaseClassName?: string;
  maskClassName?: string;
  cardBaseClassName?: string;
  cardClassName?: string;
  maskAriaLive?: 'off' | 'polite' | 'assertive';
  initialFocus?: () => HTMLElement | null;
  restoreFocus?: boolean;
  restoreFocusFallback?: () => HTMLElement | null;
  children: ComponentChildren | ((ids: ModalDialogRenderIds) => ComponentChildren);
}

export default function ModalDialog(props: ModalDialogProps) {
  const cardRef = useRef<HTMLElement | null>(null);
  const maskPointerStartedRef = useRef(false);
  const generatedId = useMemo(() => `modal-dialog-${++modalIdCounter}`, []);
  const titleId = props.titleId || `${generatedId}-title`;
  const descriptionId = `${generatedId}-description`;
  const dismissible = props.dismissible ?? true;

  useDialogLifecycle(props.open, {
    containerRef: cardRef,
    onClose: props.onClose ?? null,
    dismissible,
    initialFocus: props.initialFocus,
    restoreFocus: props.restoreFocus,
    restoreFocusFallback: props.restoreFocusFallback,
  });

  if (!props.open || typeof document === 'undefined') return null;

  const maskClass = [props.maskBaseClassName ?? 'dialog-mask', props.maskClassName].filter(Boolean).join(' ');
  const cardClass = [props.cardBaseClassName ?? 'dialog-card', props.cardClassName].filter(Boolean).join(' ');
  const content = typeof props.children === 'function'
    ? props.children({ titleId, descriptionId })
    : props.children;

  return createPortal(
    <div
      className={maskClass}
      aria-live={props.maskAriaLive}
      onPointerDown={(event) => {
        maskPointerStartedRef.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget || !maskPointerStartedRef.current || !dismissible || !props.onClose) return;
        props.onClose();
      }}
    >
      <section
        ref={cardRef}
        className={cardClass}
        role={props.role || 'dialog'}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={props.describedBy}
        tabIndex={-1}
      >
        {content}
      </section>
    </div>,
    document.body
  );
}
