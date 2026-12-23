import { t } from '@/lib/i18n';

export function CardSkeleton() {
  return (
    <div className="skeleton-card" role="status" aria-live="polite" aria-busy="true">
      <div className="skeleton-avatar" aria-hidden="true" />
      <div className="skeleton-content" aria-hidden="true">
        <div className="skeleton-line skeleton-line-lg" />
        <div className="skeleton-line" />
      </div>
      <span className="sr-only">{t('txt_loading')}</span>
    </div>
  );
}

export function ListSkeleton({ count = 5, decorative = false }: { count?: number; decorative?: boolean }) {
  const items = Array.from({ length: count }).map((_, i) => (
    <div key={i} className="skeleton-list-item" aria-hidden="true">
      <div className="skeleton-icon" />
      <div className="skeleton-content">
        <div className="skeleton-line skeleton-line-md" />
        <div className="skeleton-line skeleton-line-sm" />
      </div>
    </div>
  ));

  if (decorative) {
    return <>{items}</>;
  }

  return (
    <div role="status" aria-live="polite" aria-busy="true">
      {items}
      <span className="sr-only">{t('txt_loading')}</span>
    </div>
  );
}

export function PageSkeleton() {
  return (
    <div className="skeleton-page" role="status" aria-live="polite" aria-busy="true">
      <div className="skeleton-header" aria-hidden="true">
        <div className="skeleton-line skeleton-line-xl" />
      </div>
      <div className="skeleton-body" aria-hidden="true">
        <ListSkeleton decorative />
      </div>
      <span className="sr-only">{t('txt_loading')}</span>
    </div>
  );
}
