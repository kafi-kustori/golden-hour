import type { ReactNode } from 'react';

export type Tone = 'urgent' | 'unsure' | 'frozen' | 'bad' | 'ok' | 'muted' | 'neutral';

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <p className="state" role="status">
      {label}
    </p>
  );
}

export function ErrorNote({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="state state-error" role="alert">
      <p>{message}</p>
      {onRetry && (
        <button type="button" className="btn" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="state state-empty">{children}</p>;
}

export function RefreshError({ message }: { message: string }) {
  return (
    <p className="banner banner-warn" role="status">
      Could not refresh: {message} Showing the last loaded data.
    </p>
  );
}

export function outcomeTone(outcome: string | null): Tone {
  if (!outcome) return 'neutral';
  if (outcome === 'RECOVERED') return 'ok';
  if (outcome === 'LOST' || outcome === 'REJECTED') return 'bad';
  if (outcome === 'PARTIAL') return 'frozen';
  return 'neutral';
}

export function statusTone(status: string): Tone {
  if (status === 'FAILED') return 'bad';
  if (status === 'PENDING' || status === 'WAITING' || status === 'SUSPENDED') return 'unsure';
  if (status === 'APPROVED') return 'ok';
  return 'neutral';
}

export function resultTone(result: string | null): Tone {
  if (result === 'OK') return 'ok';
  if (result === 'FAILED' || result === 'REJECTED') return 'bad';
  if (result === 'PENDING') return 'unsure';
  return 'neutral';
}

const TERMINAL_FREEZE = new Set(['released', 'lapsed', 'rejected', 'failed', 'expired', 'cancelled']);

export function isActiveFreeze(status: string): boolean {
  return !TERMINAL_FREEZE.has(status.toLowerCase());
}

export function freezeTone(status: string): Tone {
  return isActiveFreeze(status) ? 'frozen' : 'muted';
}
