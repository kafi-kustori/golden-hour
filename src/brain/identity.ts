import type { IdentityFacts } from '../shared/brain-api';
import { amountFromText } from './understand';

const HOUR_MS = 60 * 60 * 1000;
// City Notice 2: a SIM changed in this many hours makes a one-time code insufficient.
export const SIM_FRESH_HOURS = 72;
// Naming the other side or the time takes real knowledge, so one such transfer is enough.
// An amount with only a direction can be guessed, so two of those are needed.
const FRESH_SIM_LOOSE_MATCHES = 2;

const BANGLA_DIGIT_CHARS = '০১২৩৪৫৬৭৮৯';

const DIRECTION_IN_PATTERN = new RegExp(
  [
    '\\b(?:in|incoming|received|receive|got|credited|credit|deposit|deposited)\\b',
    '\\b(?:peyechi|pelam|elam|joma|dhuklo)\\b',
    '(?:পেয়েছি|পেলাম|জমা|এসেছে)',
  ].join('|'),
  'i',
);

const DIRECTION_OUT_PATTERN = new RegExp(
  [
    '\\b(?:out|outgoing|sent|send|transferred|transfer|paid|withdrew|withdrawn|debit|debited)\\b',
    '\\b(?:pathiye|pathiyechi|diye|diyeche|ber|tulechi|gache|gese)\\b',
    '(?:পাঠিয়েছি|পাঠানো|গেছে|গিয়েছে|তুলেছি|বের)',
  ].join('|'),
  'i',
);

function toAsciiDigits(text: string): string {
  return text.replace(/[০-৯]/g, (digit) => String(BANGLA_DIGIT_CHARS.indexOf(digit)));
}

function normalizeClaim(claim: string): string {
  return toAsciiDigits(claim).toLowerCase().replace(/,/g, '');
}

function claimMentionsAmount(normalized: string, amount: number): boolean {
  const digits = String(amount);
  const exactPattern = new RegExp(`(?:^|[^0-9])${digits}(?:[^0-9]|$)`);
  if (exactPattern.test(normalized)) {
    return true;
  }
  return amountFromText(normalized) === amount;
}

function claimMentionsCounterparty(normalized: string, other: string | undefined, otherBank: string): boolean {
  if (other && normalized.includes(other.toLowerCase())) {
    return true;
  }
  if (otherBank && normalized.includes(otherBank.toLowerCase())) {
    return true;
  }
  return false;
}

function claimMentionsDirection(normalized: string, dir: 'IN' | 'OUT'): boolean {
  const pattern = dir === 'IN' ? DIRECTION_IN_PATTERN : DIRECTION_OUT_PATTERN;
  return pattern.test(normalized);
}

function claimMentionsTime(normalized: string, at: string): boolean {
  const date = at.slice(0, 10);
  if (date.length === 10 && normalized.includes(date)) {
    return true;
  }
  const timeMatch = at.match(/T(\d{2}):(\d{2})/);
  if (!timeMatch) {
    return false;
  }
  const hour24 = Number(timeMatch[1]);
  const minuteText = timeMatch[2];
  const hourText = timeMatch[1];
  if (normalized.includes(`${hourText}:${minuteText}`)) {
    return true;
  }
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  if (normalized.includes(`${hour12}:${minuteText}`)) {
    return true;
  }
  const meridiem = hour24 >= 12 ? 'pm' : 'am';
  const clockPattern = new RegExp(`(?:^|[^0-9])${hour12}\\s*${meridiem}(?:[^a-z]|$)`);
  return clockPattern.test(normalized);
}

interface ActivityMatches {
  /** Transfers the caller described correctly. */
  total: number;
  /** Those where the caller also knew the other side or the time. */
  detailed: number;
}

function countMatches(facts: IdentityFacts): ActivityMatches {
  const claim = normalizeClaim(facts.recent_activity_claim ?? '');
  // Keyed by amount: one mention of 5,000 Tk must not count for two transfers of 5,000 Tk.
  const described = new Map<number, boolean>();
  for (const transfer of facts.recent_transfers) {
    if (!claimMentionsAmount(claim, transfer.amount)) {
      continue;
    }
    const detailed = claimMentionsCounterparty(claim, transfer.other, transfer.other_bank)
      || claimMentionsTime(claim, transfer.at);
    if (detailed || claimMentionsDirection(claim, transfer.dir)) {
      described.set(transfer.amount, detailed || described.get(transfer.amount) === true);
    }
  }
  return { total: described.size, detailed: [...described.values()].filter(Boolean).length };
}

function isSimFreshlyChanged(simChanged: string | null | undefined, now: string): boolean {
  if (!simChanged) {
    return false;
  }
  const changedMs = Date.parse(simChanged);
  const nowMs = Date.parse(now);
  if (!Number.isFinite(changedMs) || !Number.isFinite(nowMs)) {
    return false;
  }
  const elapsed = nowMs - changedMs;
  return elapsed >= 0 && elapsed <= SIM_FRESH_HOURS * HOUR_MS;
}

export function judgeIdentity(facts: IdentityFacts): { owner: boolean; verified: boolean; reason: string } {
  const owner = facts.customer_accounts.includes(facts.account.account_id);
  if (owner) {
    return {
      owner: true,
      verified: true,
      reason: `Account ${facts.account.account_id} belongs to the logged-in customer.`,
    };
  }

  const codeMatches = facts.code_sent !== null
    && facts.code_given !== null
    && facts.code_given.trim() === facts.code_sent.trim();
  const matches = countMatches(facts);

  if (isSimFreshlyChanged(facts.account.sim_changed, facts.now)) {
    const knowsAccount = matches.detailed >= 1 || matches.total >= FRESH_SIM_LOOSE_MATCHES;
    return {
      owner: false,
      verified: knowsAccount,
      reason: knowsAccount
        ? `SIM changed within ${SIM_FRESH_HOURS} hours, so the code is ignored; the caller described ${matches.total} recent transfer(s) as only someone who knows the account could.`
        : `SIM changed within ${SIM_FRESH_HOURS} hours, so the code does not count, and the caller did not describe the recent activity closely enough.`,
    };
  }

  if (!codeMatches) {
    return {
      owner: false,
      verified: false,
      reason: 'The caller neither owns the account nor gave the correct one-time code.',
    };
  }
  if (matches.total < 1) {
    return {
      owner: false,
      verified: false,
      reason: 'The code was correct, but the recent activity description did not match any recent transfer.',
    };
  }
  return {
    owner: false,
    verified: true,
    reason: `The correct code was given and the recent activity description matched ${matches.total} recent transfer(s).`,
  };
}
