import { createPortal } from 'preact/compat';
import { useMemo, useRef } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { X } from 'lucide-preact';
import { useDialogLifecycle } from '@/components/ModalDialog';
import { t } from '@/lib/i18n';

let drawerIdCounter = 0;

export interface ModalDrawerProps {
  open: boolean;
  isMobileLayout: boolean;
  title: string;
  onClose: () => void;
  restoreFocusFallback?: () => HTMLElement | null;
  children: ComponentChildren;
}

export default function ModalDrawer(props: ModalDrawerProps) {
  const drawerRef = useRef<HTMLElement | null>(null);
  const maskPointerStartedRef = useRef(false);
  const titleId = useMemo(() => `modal-drawer-${++drawerIdCounter}-title`, []);
  const active = props.isMobileLayout && props.open;

  useDialogLifecycle(active, {
    containerRef: drawerRef,
    onClose: props.onClose,
    dismissible: true,
    restoreFocusFallback: props.restoreFocusFallback,
  });

  if (!props.isMobileLayout) {
    return <aside className="sidebar">{props.children}</aside>;
  }

  if (!props.open || typeof document === 'undefined') return null;

  return createPortal(
    <>
      <div
        className="mobile-sidebar-mask open"
        onPointerDown={(event) => {
          maskPointerStartedRef.current = event.target === event.currentTarget;
        }}
        onClick={(event) => {
          if (event.target !== event.currentTarget || !maskPointerStartedRef.current) return;
          props.onClose();
        }}
      />
      <aside
        ref={drawerRef}
        className="sidebar mobile-sidebar-sheet open"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="mobile-sidebar-head">
          <h2 id={titleId} className="mobile-sidebar-title">{props.title}</h2>
          <button
            type="button"
            className="mobile-sidebar-close"
            onClick={props.onClose}
            aria-label={t('txt_close')}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        {props.children}
      </aside>
    </>,
    document.body
  );
}
