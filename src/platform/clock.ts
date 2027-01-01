const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

export type TimeInput = string | number | Date;

export interface CityClockInput {
  starts_at?: TimeInput | null;
  seconds_per_minute?: number | string | null;
  lastEventAt?: TimeInput | null;
  lastEventReceivedAt?: TimeInput | null;
}

function toMs(value: TimeInput): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  return Date.parse(value);
}

function requireMs(value: TimeInput): number {
  const ms = toMs(value);
  if (!Number.isFinite(ms)) throw new Error(`Invalid time: ${String(value)}`);
  return ms;
}

/** ISO time in Dhaka (+06:00), to the second. */
export function isoDhaka(date: TimeInput): string {
  const ms = Math.floor(requireMs(date) / 1000) * 1000;
  const shifted = new Date(ms + DHAKA_OFFSET_MS);
  const yyyy = shifted.getUTCFullYear().toString().padStart(4, '0');
  const mm = (shifted.getUTCMonth() + 1).toString().padStart(2, '0');
  const dd = shifted.getUTCDate().toString().padStart(2, '0');
  const hh = shifted.getUTCHours().toString().padStart(2, '0');
  const mi = shifted.getUTCMinutes().toString().padStart(2, '0');
  const ss = shifted.getUTCSeconds().toString().padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+06:00`;
}

export function minutesBetween(a: TimeInput, b: TimeInput): number {
  return (requireMs(b) - requireMs(a)) / 60_000;
}

/**
 * City time advances from the latest known event (or the run start) at
 * `seconds_per_minute` real seconds per city minute.
 */
export function cityNow(clock: CityClockInput, realNow: TimeInput = Date.now()): string {
  const realMs = requireMs(realNow);
  const baseMs = clock.lastEventAt != null
    ? requireMs(clock.lastEventAt)
    : clock.starts_at != null
      ? requireMs(clock.starts_at)
      : null;
  if (baseMs === null) return isoDhaka(realMs);

  const anchorMs = clock.lastEventReceivedAt != null ? requireMs(clock.lastEventReceivedAt) : null;
  if (anchorMs === null) return isoDhaka(baseMs);

  const spm = Number(clock.seconds_per_minute);
  const secondsPerMinute = Number.isFinite(spm) && spm > 0 ? spm : 60;
  const elapsedRealMs = Math.max(0, realMs - anchorMs);
  let cityMs = baseMs + (elapsedRealMs * 60_000) / (secondsPerMinute * 1000);
  if (clock.starts_at != null) {
    const startMs = requireMs(clock.starts_at);
    if (Number.isFinite(startMs)) cityMs = Math.max(cityMs, startMs);
  }
  return isoDhaka(cityMs);
}
