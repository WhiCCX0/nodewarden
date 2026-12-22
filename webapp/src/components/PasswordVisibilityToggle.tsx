import { Eye, EyeOff } from 'lucide-preact';
import { t } from '@/lib/i18n';

interface PasswordVisibilityToggleProps {
  visible: boolean;
  onToggle: () => void;
  className?: string;
  size?: number;
  disabled?: boolean;
}

export default function PasswordVisibilityToggle({
  visible,
  onToggle,
  className = 'eye-btn',
  size = 16,
  disabled = false,
}: PasswordVisibilityToggleProps) {
  const label = visible ? t('txt_hide_password') : t('txt_show_password');

  return (
    <button
      type="button"
      className={className}
      onClick={onToggle}
      disabled={disabled}
      aria-label={label}
      aria-pressed={visible}
      title={label}
    >
      {visible ? <EyeOff size={size} aria-hidden="true" /> : <Eye size={size} aria-hidden="true" />}
    </button>
  );
}
