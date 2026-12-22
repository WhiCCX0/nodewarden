import type { ComponentChildren } from 'preact';

export interface InlineAlertProps {
  id?: string;
  variant?: 'local' | 'status' | 'custom';
  className?: string;
  children?: ComponentChildren;
}

export default function InlineAlert({ id, variant = 'local', className, children }: InlineAlertProps) {
  if (!children) return null;
  const baseClass = variant === 'status' ? 'status-error' : variant === 'custom' ? '' : 'local-error';
  const classes = [baseClass, className].filter(Boolean).join(' ');
  return (
    <div id={id} className={classes || undefined} role="alert" aria-live="assertive" aria-atomic="true">
      {children}
    </div>
  );
}
