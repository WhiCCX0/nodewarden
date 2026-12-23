import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { t } from '@/lib/i18n';

interface BackupIncludeAttachmentsFieldProps {
  checked: boolean;
  disabled?: boolean;
  showHelp?: boolean;
  showLabel?: boolean;
  onChange: (checked: boolean) => void;
}

export function BackupIncludeAttachmentsField(props: BackupIncludeAttachmentsFieldProps) {
  const helpId = useId();
  const [pinned, setPinned] = useState(false);
  const [preview, setPreview] = useState(false);
  const open = pinned || preview;
  function dismiss() {
    setPinned(false);
    setPreview(false);
  }
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!open) return;

    function handlePointerDown(event: PointerEvent) {
      if (!wrapRef.current?.contains(event.target as Node)) {
        dismiss();
      }
    }

    function handleEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      dismiss();
    }
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleEscape, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleEscape, true);
    };
  }, [open]);

  return (
    <div className="backup-option-field">
      <label className="backup-option-label">
        <input
          type="checkbox"
          checked={props.checked}
          disabled={props.disabled}
          onInput={(event) => props.onChange((event.currentTarget as HTMLInputElement).checked)}
        />
        {props.showLabel !== false ? <span>{t('txt_backup_include_attachments')}</span> : null}
      </label>
      {props.showHelp !== false ? (
        <div
          ref={wrapRef}
          className={`backup-help-wrap ${open ? 'open' : ''}`}
          onMouseEnter={() => setPreview(true)}
          onMouseLeave={() => {
            if (!wrapRef.current?.querySelector(':focus-visible')) setPreview(false);
          }}
        >
          <button
            type="button"
            className="backup-help-trigger"
            aria-label={t('txt_backup_include_attachments_help_button')}
            aria-expanded={open ? 'true' : 'false'}
            aria-describedby={helpId}
            onFocus={() => setPreview(true)}
            onBlur={dismiss}
            onClick={() => pinned ? dismiss() : setPinned(true)}
          >
            ?
          </button>
          <div id={helpId} className="backup-help-bubble" role="tooltip">
            {t('txt_backup_include_attachments_help')}
          </div>
        </div>
      ) : null}
    </div>
  );
}
