import { useCallback, useState } from 'preact/hooks';
import type { ToastMessage } from '@/lib/types';

export function useToastManager() {
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const removeToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((toast) => toast.id !== id));
  }, []);

  function pushToast(type: ToastMessage['type'], text: string) {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setToasts((prev) => [...prev.slice(-3), { id, type, text }]);
  }

  return {
    toasts,
    pushToast,
    removeToast,
    clearToasts: () => setToasts([]),
  };
}
