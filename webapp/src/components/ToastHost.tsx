import { useEffect, useState } from 'preact/hooks';
import { t } from '@/lib/i18n';
import type { ToastMessage } from '@/lib/types';

interface ToastHostProps {
  toasts: ToastMessage[];
  onClose: (id: string) => void;
}

function ToastItem({ toast, onClose }: { toast: ToastMessage; onClose: ToastHostProps['onClose'] }) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const timed = toast.type === 'success' && !hovered && !focused;
  useEffect(() => {
    if (!timed) return;
    const timer = window.setTimeout(() => onClose(toast.id), 4500);
    return () => window.clearTimeout(timer);
  }, [timed, toast.id, onClose]);

  return (
    <li
      className={`toast-item ${toast.type}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div className="toast-text" role={toast.type === 'error' ? 'alert' : 'status'}>{toast.text}</div>
      <button type="button" className="toast-close" onClick={() => onClose(toast.id)} aria-label={t('txt_close')}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M3 3l8 8M11 3l-8 8" />
        </svg>
      </button>
      {timed && <div className="toast-progress" />}
    </li>
  );
}

export default function ToastHost({ toasts, onClose }: ToastHostProps) {
  if (!toasts.length) return null;
  return (
    <ul className="toast-stack">
      {toasts.map((toast) => <ToastItem key={toast.id} toast={toast} onClose={onClose} />)}
    </ul>
  );
}
