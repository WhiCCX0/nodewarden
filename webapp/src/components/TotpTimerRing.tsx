import type { TotpCodeResult } from '@/lib/crypto';
import { t } from '@/lib/i18n';

const TOTP_RING_RADIUS = 14;
const TOTP_RING_CIRCUMFERENCE = 2 * Math.PI * TOTP_RING_RADIUS;

interface TotpTimerRingProps {
  live: TotpCodeResult | null;
}

export default function TotpTimerRing({ live }: TotpTimerRingProps) {
  const remain = live ? live.remain : 0;
  const period = Math.max(1, live?.period || 30);
  const progress = live ? Math.max(0, Math.min(period, live.remain)) / period : 0;
  const label = t('txt_refresh_in_seconds_s', { seconds: remain });

  return (
    <div
      className="totp-timer"
      role="timer"
      aria-live="off"
      title={label}
      aria-label={label}
    >
      <svg viewBox="0 0 36 36" className="totp-ring" role="presentation" aria-hidden="true">
        <circle className="totp-ring-track" cx="18" cy="18" r={TOTP_RING_RADIUS} />
        <circle
          className="totp-ring-progress"
          cx="18"
          cy="18"
          r={TOTP_RING_RADIUS}
          style={{
            strokeDasharray: `${TOTP_RING_CIRCUMFERENCE} ${TOTP_RING_CIRCUMFERENCE}`,
            strokeDashoffset: String(
              TOTP_RING_CIRCUMFERENCE - TOTP_RING_CIRCUMFERENCE * progress
            ),
          }}
        />
      </svg>
      <span className="totp-timer-value" aria-hidden="true">{remain}</span>
    </div>
  );
}
