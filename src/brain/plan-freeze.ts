import type {
  EvidenceKind,
  Policy,
  ReportFacts,
  Transfer,
} from '../shared/types';
import type {
  ConfirmPlan,
  ConfirmRequest,
  EvidenceOnHand,
  FreezePlan,
  FreezeRequest,
  Need,
} from '../shared/brain-api';

const CITY_OFFSET_MS = 6 * 60 * 60 * 1000;
const NIGHT_CHANNEL = 'NIGHT';

interface PoliceReportCheck {
  valid: boolean;
  fileId: string | null;
  reason: string | null;
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}

function parseClockMinutes(value: string): number | null {
  const parts = value.split(':');
  if (parts.length !== 2) {
    return null;
  }
  const hours = Number(parts[0]);
  const minutes = Number(parts[1]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) {
    return null;
  }
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return null;
  }
  return hours * 60 + minutes;
}

function cityMinutesOfDay(now: string): number | null {
  const ms = Date.parse(now);
  if (!Number.isFinite(ms)) {
    return null;
  }
  // The city clock is fixed at +06:00 regardless of the offset written on `now`.
  const shifted = new Date(ms + CITY_OFFSET_MS);
  return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
}

function isInsideNightWindow(now: string, from: string, to: string): boolean {
  const current = cityMinutesOfDay(now);
  const start = parseClockMinutes(from);
  const end = parseClockMinutes(to);
  if (current === null || start === null || end === null || start === end) {
    return false;
  }
  if (start < end) {
    return current >= start && current < end;
  }
  // A window such as 23:30 to 06:00 crosses midnight; the end is exclusive.
  return current >= start || current < end;
}

function validatePoliceReport(
  report: { file_id: string; facts: ReportFacts } | null,
  amount: number,
  victimTransfers: Transfer[],
): PoliceReportCheck {
  if (!report) {
    return { valid: false, fileId: null, reason: 'A police report is required but none was provided.' };
  }
  const facts = report.facts;
  if (!facts.readable) {
    return { valid: false, fileId: null, reason: 'The police report file could not be read.' };
  }

  const mismatches: string[] = [];
  const victimTotal = victimTransfers.reduce((sum, transfer) => sum + transfer.amount, 0);
  const reportRefs = new Set(facts.transfer_refs.map((ref) => ref.trim().toUpperCase()));
  const matchedVictims = victimTransfers.filter((transfer) => reportRefs.has(transfer.ref.trim().toUpperCase()));

  if (victimTransfers.length > 0) {
    const amountMatches = facts.amount !== null
      && (facts.amount === victimTotal || matchedVictims.some((transfer) => transfer.amount === facts.amount));
    if (!amountMatches) {
      const shown = facts.amount === null ? 'no readable amount' : `${facts.amount} Tk`;
      mismatches.push(
        `The police report amount (${shown}) does not match the victim transfer amount (${victimTotal} Tk).`,
      );
    }
    if (matchedVictims.length === 0) {
      const reportRefsText = facts.transfer_refs.length > 0 ? facts.transfer_refs.join(', ') : 'none';
      const victimRefs = victimTransfers.map((transfer) => transfer.ref).join(', ');
      mismatches.push(
        `The police report transaction (${reportRefsText}) does not match the victim transfer (${victimRefs}).`,
      );
    }
  } else {
    if (facts.amount === null || facts.amount !== amount) {
      const shown = facts.amount === null ? 'no readable amount' : `${facts.amount} Tk`;
      mismatches.push(
        `The police report amount (${shown}) does not match the reported amount (${amount} Tk).`,
      );
    }
    if (facts.transfer_refs.length === 0) {
      mismatches.push('The police report does not name a matching transaction.');
    }
  }

  if (mismatches.length > 0) {
    return { valid: false, fileId: null, reason: mismatches.join(' ') };
  }
  return { valid: true, fileId: report.file_id, reason: null };
}

interface CollectAsk {
  account_id: string;
  amount: number;
  evidence: EvidenceOnHand;
  victim_transfers: Transfer[];
}

interface CollectResult {
  ids: string[];
  needs: Need[];
  problems: string[];
}

function collectEvidence(
  requiredKinds: EvidenceKind[],
  approvalAbove: number | null,
  policeAbove: number | null,
  ask: CollectAsk,
): CollectResult {
  const ids: string[] = [];
  const needs: Need[] = [];
  const problems: string[] = [];
  const kindSet = new Set<EvidenceKind>(requiredKinds);

  if (kindSet.has('TRACE')) {
    if (ask.evidence.trace_refs.length > 0) {
      ids.push(...ask.evidence.trace_refs);
    } else {
      problems.push('A trace of the stolen money is required but no trace transfer id was provided.');
    }
  }

  if (kindSet.has('ACCOUNT_CHECK')) {
    if (ask.evidence.account_checked) {
      ids.push(ask.account_id);
    } else {
      problems.push('An account check is required but the account has not been checked.');
    }
  }

  if (kindSet.has('STATEMENT')) {
    if (ask.evidence.statement_ids.length > 0) {
      ids.push(...ask.evidence.statement_ids);
    } else if (!needs.includes('STATEMENT')) {
      needs.push('STATEMENT');
    }
  }

  const approvalRequired = kindSet.has('APPROVAL')
    || (approvalAbove !== null && ask.amount > approvalAbove);
  if (approvalRequired) {
    if (ask.evidence.approval_id) {
      ids.push(ask.evidence.approval_id);
    } else if (!needs.includes('APPROVAL')) {
      needs.push('APPROVAL');
    }
  }

  const policeRequired = kindSet.has('POLICE_REPORT')
    || (policeAbove !== null && ask.amount > policeAbove);
  if (policeRequired) {
    const check = validatePoliceReport(ask.evidence.police_report, ask.amount, ask.victim_transfers);
    if (check.valid && check.fileId) {
      ids.push(check.fileId);
    } else {
      if (!needs.includes('POLICE_REPORT')) {
        needs.push('POLICE_REPORT');
      }
      if (check.reason) {
        problems.push(check.reason);
      }
    }
  }

  return { ids: unique(ids), needs, problems };
}

function describeProblems(collected: CollectResult): string {
  const parts: string[] = [];
  if (collected.needs.length > 0) {
    parts.push(`Missing evidence: ${collected.needs.join(', ')}.`);
  }
  parts.push(...collected.problems);
  return parts.join(' ');
}

export function planFreeze(
  policy: Policy,
  ask: {
    account_id: string;
    amount: number;
    evidence: EvidenceOnHand;
    victim_transfers: Transfer[];
    now: string;
  },
): FreezePlan {
  if (ask.amount <= 0) {
    return { requests: [], needs: [], reason: 'The freeze amount must be greater than zero.' };
  }

  const collected = collectEvidence(
    policy.freeze.evidence,
    policy.freeze.approval_above,
    policy.freeze.police_report_above,
    ask,
  );

  if (collected.needs.length > 0 || collected.problems.length > 0) {
    return {
      requests: [],
      needs: collected.needs,
      reason: describeProblems(collected),
    };
  }

  const reasonParts: string[] = [];
  const amounts: number[] = [];
  const max = policy.freeze.max_per_request;

  if (max !== null && ask.amount > max) {
    if (policy.freeze.may_split) {
      let remaining = ask.amount;
      while (remaining > 0) {
        const chunk = Math.min(max, remaining);
        amounts.push(chunk);
        remaining -= chunk;
      }
      reasonParts.push(
        `Split into ${amounts.length} requests because one request is limited to ${max} Tk and splitting is allowed.`,
      );
    } else {
      amounts.push(max);
      reasonParts.push(
        `Asked for ${max} Tk (the bank's maximum per request) instead of ${ask.amount} Tk because this bank does not allow splitting one freeze into several requests.`,
      );
    }
  } else {
    amounts.push(ask.amount);
  }

  const night = policy.freeze.night_channel;
  const useNightChannel = night !== null && isInsideNightWindow(ask.now, night.from, night.to);
  if (useNightChannel) {
    reasonParts.push(`The city time is inside the night window ${night.from}-${night.to}, so channel NIGHT is used.`);
  }
  if (reasonParts.length === 0) {
    reasonParts.push('Evidence is complete and the requested amount fits the policy limit.');
  }

  const requests: FreezeRequest[] = amounts.map((amount) => {
    const request: FreezeRequest = {
      type: 'REQUEST_FREEZE',
      account_id: ask.account_id,
      amount,
      basis: policy.basis,
      evidence: [...collected.ids],
    };
    if (useNightChannel) {
      request.channel = NIGHT_CHANNEL;
    }
    return request;
  });

  return { requests, needs: collected.needs, reason: reasonParts.join(' ') };
}

export function planConfirm(
  policy: Policy,
  ask: {
    freeze_id: string;
    account_id: string;
    amount: number;
    evidence: EvidenceOnHand;
    victim_transfers: Transfer[];
  },
): ConfirmPlan {
  // City Notice 1: a freeze made under a withdrawn rule must meet the new one. A bank without a
  // confirmation step of its own then wants what it wants for a new freeze.
  const collected = policy.confirm
    ? collectEvidence(policy.confirm.evidence, null, policy.confirm.police_report_above, ask)
    : collectEvidence(policy.freeze.evidence, policy.freeze.approval_above, policy.freeze.police_report_above, ask);

  if (collected.needs.length > 0 || collected.problems.length > 0) {
    return {
      request: null,
      needs: collected.needs,
      reason: describeProblems(collected),
    };
  }

  const request: ConfirmRequest = {
    type: 'CONFIRM_FREEZE',
    freeze_id: ask.freeze_id,
    basis: policy.basis,
    evidence: collected.ids,
  };
  return {
    request,
    needs: [],
    reason: 'Confirmation evidence is complete.',
  };
}
