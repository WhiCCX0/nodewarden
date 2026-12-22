import { t } from '@/lib/i18n';
import type { ToastMessage } from '@/lib/types';

interface ToastHostProps {
  toasts: ToastMessage[];
  onClose: (id: string) => void;
}

function renderToastItem(toast: ToastMessage, onClose: (id: string) => void) {
  return (
    <li key={toast.id} className={`toast-item ${toast.type}`}>
      <div className="toast-text">{toast.text}</div>
      <button type="button" className="toast-close" onClick={() => onClose(toast.id)} aria-label={t('txt_close')}>
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M3 3l8 8M11 3l-8 8" />
        </svg>
      </button>
      <div className="toast-progress" aria-hidden="true" />
    </li>
  );
}

export default function ToastHost({ toasts, onClose }: ToastHostProps) {
  const politeToasts = toasts.filter((toast) => toast.type !== 'error');
  const assertiveToasts = toasts.filter((toast) => toast.type === 'error');

  return (
    <div className="toast-stack">
      <ul className="toast-list" role="status" aria-live="polite" aria-atomic="true">
        {politeToasts.map((toast) => renderToastItem(toast, onClose))}
      </ul>
      <ul className="toast-list" role="alert" aria-live="assertive" aria-atomic="true">
        {assertiveToasts.map((toast) => renderToastItem(toast, onClose))}
      </ul>
    </div>
  );
}
