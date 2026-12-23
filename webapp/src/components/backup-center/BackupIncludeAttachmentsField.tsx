import { useId, useRef } from 'preact/hooks';
import { useDismissibleTooltip } from '@/components/ui/useDismissibleLayer';
import { t } from '@/lib/i18n';

interface BackupIncludeAttachmentsFieldProps {
  checked: boolean;
  disabled?: boolean;
  showHelp?: boolean;
  showLabel?: boolean;
  onChange: (checked: boolean) => void;
}

export function BackupIncludeAttachmentsField(props: BackupIncludeAttachmentsFieldProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const tooltipId = useId();
  const { open, dismissed, toggle } = useDismissibleTooltip({ wrapRef });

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
          className={`backup-help-wrap ${open ? 'open' : ''} ${dismissed ? 'dismissed' : ''}`}
        >
          <button
            type="button"
            className="backup-help-trigger"
            aria-label={t('txt_backup_include_attachments_help_button')}
            aria-expanded={open ? 'true' : 'false'}
            aria-describedby={dismissed ? undefined : tooltipId}
            onClick={toggle}
          >
            ?
          </button>
          <div id={tooltipId} className="backup-help-bubble" role="tooltip">
            {t('txt_backup_include_attachments_help')}
          </div>
        </div>
      ) : null}
    </div>
  );
}
