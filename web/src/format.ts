const taka = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

const dhakaDateTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Dhaka',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export function formatTk(amount: number | null | undefined): string {
  if (amount === null || amount === undefined) return '—';
  return `${taka.format(amount)} Tk`;
}

export function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return taka.format(value);
}

/** Timestamps in Asia/Dhaka (Bangladesh Standard Time). */
export function formatTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return dhakaDateTime.format(date);
}

export function formatConfidence(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return `${Math.round(value * 100)}%`;
}

export function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  const maxDigits = value === 0 ? 2 : value < 0.01 ? 6 : value < 1 ? 4 : 2;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: maxDigits,
  }).format(value);
}

export function bankLabel(bankId: string | null | undefined, banks: Record<string, string>): string {
  if (!bankId) return '—';
  return banks[bankId] ?? bankId;
}

export function banksToMap(banks: { id: string; name: string }[]): Record<string, string> {
  return Object.fromEntries(banks.map((bank) => [bank.id, bank.name]));
}
