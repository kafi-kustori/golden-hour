import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bankName,
  canViewCase,
  isPhoneKey,
  maskAccount,
  redactCaseHeader,
  redactFreeze,
  redactLinkedCases,
  redactPhones,
  redactStep,
  redactTransfer,
  roleInCase,
  visibilityNote,
  type CaseBankRow,
  type CaseHeader,
  type FreezeRecord,
  type LinkedCaseCandidate,
  type StepRecord,
  type TransferRecord,
  type Viewer,
} from '../../src/portal/access.ts';

const HOME_BCB: Viewer = { role: 'OFFICER', bank: 'BCB', name: 'BCB Officer' };
const HOLDER_NEON: Viewer = { role: 'OFFICER', bank: 'NEON', name: 'Neon Officer' };
const OTHER_DOEL: Viewer = { role: 'OFFICER', bank: 'DOEL', name: 'Doel Officer' };
const ADMIN: Viewer = { role: 'ADMIN', bank: null, name: 'Administrator' };

const CASE_BANKS: CaseBankRow[] = [
  { bank: 'BCB', role: 'HOME' },
  { bank: 'NEON', role: 'HOLDER' },
];

function makeHeader(overrides: Partial<CaseHeader> = {}): CaseHeader {
  return {
    id: 'case-1',
    run: 'run-1',
    cityCaseId: 'K-1',
    status: 'OPEN',
    intent: 'THEFT_REPORT',
    outcome: 'PARTIAL',
    summary: 'Rahim Uddin reported a stolen transfer to an unknown account.',
    customerId: 'CUST-001',
    customerName: 'Rahim Uddin',
    homeBank: 'BCB',
    claimedAmount: 85000,
    stolenAmount: 85000,
    frozenAmount: 40000,
    confidence: 0.82,
    urgent: true,
    unsure: ['Recipient account owner is unverified'],
    messageToCaller: 'Dear Rahim Uddin, we have started a freeze.',
    reportToBank: 'BCB report: freeze 40,000 Tk at NEON.',
    openedAt: '2026-12-01T09:00:00.000Z',
    updatedAt: '2026-12-01T09:05:00.000Z',
    closedAt: null,
    ...overrides,
  };
}

function makeStep(overrides: Partial<StepRecord> = {}): StepRecord {
  return {
    id: '10',
    at: '2026-12-01T09:00:01.000Z',
    cityAt: '2026-12-01T15:00:01.000Z',
    kind: 'LOOKUP',
    title: 'Checked recipient account at Doel Wallet',
    detail: 'Owner phone 01712345678 matched a mule list.',
    result: 'OK',
    bank: 'DOEL',
    documents: ['statement-doel-1'],
    evidence: ['TRACE', 'ACCOUNT_CHECK'],
    data: { account_id: 'DW-123490', phone: '01712345678' },
    ...overrides,
  };
}

function makeTransfer(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    ref: 'TR-1',
    at: '2026-12-01T09:00:00.000Z',
    amount: 85000,
    stolenPart: 85000,
    hop: 1,
    fromAccount: 'BC-100001',
    toAccount: 'DW-123490',
    fromBank: 'BCB',
    toBank: 'DOEL',
    ...overrides,
  };
}

function makeFreeze(overrides: Partial<FreezeRecord> = {}): FreezeRecord {
  return {
    freezeId: 'FR-1',
    caseId: 'case-1',
    accountId: 'NB-555555',
    bank: 'NEON',
    amount: 40000,
    kind: 'TEMPORARY',
    status: 'ACTIVE',
    basis: 'NB-C14',
    evidence: ['TRACE'],
    expiresAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T09:10:00.000Z',
    ...overrides,
  };
}

test('roleInCase resolves HOME, HOLDER, unrelated bank and admin', () => {
  assert.equal(roleInCase(CASE_BANKS, HOME_BCB), 'HOME');
  assert.equal(roleInCase(CASE_BANKS, HOLDER_NEON), 'HOLDER');
  assert.equal(roleInCase(CASE_BANKS, OTHER_DOEL), null);
  assert.equal(roleInCase([], ADMIN), 'ADMIN');
  assert.equal(roleInCase(CASE_BANKS, ADMIN), 'ADMIN');

  assert.equal(canViewCase(CASE_BANKS, HOME_BCB), true);
  assert.equal(canViewCase(CASE_BANKS, HOLDER_NEON), true);
  assert.equal(canViewCase(CASE_BANKS, OTHER_DOEL), false);
  assert.equal(canViewCase([], OTHER_DOEL), false);
  assert.equal(canViewCase([], ADMIN), true);
});

test('a bank with both HOME and HOLDER rows is treated as HOME; bankless officers see nothing', () => {
  const both: CaseBankRow[] = [
    { bank: 'BCB', role: 'HOLDER' },
    { bank: 'BCB', role: 'HOME' },
  ];
  assert.equal(roleInCase(both, HOME_BCB), 'HOME');
  assert.equal(roleInCase(CASE_BANKS, { role: 'OFFICER', bank: null, name: 'Nobody' }), null);
});

test('a case is invisible to an unrelated bank (404 material)', () => {
  assert.equal(canViewCase(CASE_BANKS, OTHER_DOEL), false);
  assert.equal(roleInCase(CASE_BANKS, OTHER_DOEL), null);
});

test('redactCaseHeader keeps caller details for HOME and admin, hides them for HOLDER', () => {
  const header = makeHeader();

  const home = redactCaseHeader(header, HOME_BCB, 'HOME');
  assert.deepEqual(home, header);

  const admin = redactCaseHeader(header, ADMIN, 'ADMIN');
  assert.deepEqual(admin, header);

  const holder = redactCaseHeader(header, HOLDER_NEON, 'HOLDER');
  assert.equal(holder.customerName, 'Customer of BCB');
  assert.equal(holder.customerId, null);
  assert.equal(holder.messageToCaller, null);
  assert.equal(holder.reportToBank, null);
  assert.equal(holder.summary?.includes('Rahim Uddin'), false);
  assert.equal(holder.summary?.includes('Customer of BCB'), true);
  assert.equal(holder.homeBank, 'BCB');
  assert.equal(holder.stolenAmount, 85000);
  assert.equal(holder.frozenAmount, 40000);
  assert.deepEqual(holder.unsure, header.unsure);
  // The input is not mutated.
  assert.equal(header.customerName, 'Rahim Uddin');
  assert.equal(header.messageToCaller, 'Dear Rahim Uddin, we have started a freeze.');
});

test('redactCaseHeader without a home bank falls back to a generic customer label', () => {
  const holder = redactCaseHeader(makeHeader({ homeBank: null, customerName: null, summary: null }), HOLDER_NEON, 'HOLDER');
  assert.equal(holder.customerName, 'Customer');
});

test("another bank's step keeps time, kind and result but loses its contents", () => {
  const step = makeStep();
  const visible = redactStep(step, HOME_BCB, 'HOME');

  assert.equal(visible.title, 'A step at Doel Wallet');
  assert.equal(visible.at, step.at);
  assert.equal(visible.cityAt, step.cityAt);
  assert.equal(visible.kind, step.kind);
  assert.equal(visible.result, 'OK');
  assert.equal(visible.id, '10');
  assert.equal('detail' in visible, false);
  assert.equal('data' in visible, false);
  assert.equal('evidence' in visible, false);
  assert.equal('documents' in visible, false);
  assert.equal(JSON.stringify(visible).includes('01712345678'), false);
  assert.equal(JSON.stringify(visible).includes('TRACE'), false);
});

test("a bank sees its own steps in full, and so does admin", () => {
  const step = makeStep({ bank: 'DOEL' });
  const owner = redactStep(step, OTHER_DOEL, 'HOLDER');
  assert.equal(owner.title, step.title);
  assert.equal(owner.detail, step.detail);
  assert.deepEqual(owner.data, step.data);
  assert.deepEqual(owner.evidence, step.evidence);
  assert.deepEqual(owner.documents, step.documents);

  const admin = redactStep(step, ADMIN, 'ADMIN');
  assert.equal(admin.title, step.title);
  assert.equal(admin.detail, step.detail);
  assert.deepEqual(admin.data, step.data);
});

test('HOME sees null-bank steps in full', () => {
  const step = makeStep({ bank: null, kind: 'UNDERSTAND', title: 'Read the caller message' });
  const visible = redactStep(step, HOME_BCB, 'HOME');
  assert.equal(visible.detail, step.detail);
  assert.deepEqual(visible.data, step.data);
  assert.deepEqual(visible.evidence, step.evidence);
  assert.deepEqual(visible.documents, step.documents);
});

test('HOLDER sees null-bank steps without data and without detail for UNDERSTAND and REPLY', () => {
  for (const kind of ['UNDERSTAND', 'REPLY']) {
    const step = makeStep({ bank: null, kind });
    const visible = redactStep(step, HOLDER_NEON, 'HOLDER');
    assert.equal(visible.title, step.title);
    assert.equal(visible.kind, kind);
    assert.equal('data' in visible, false);
    assert.equal('detail' in visible, false);
    assert.deepEqual(visible.evidence, step.evidence);
    assert.deepEqual(visible.documents, step.documents);
  }

  const other = makeStep({ bank: null, kind: 'ASSESS' });
  const visibleOther = redactStep(other, HOLDER_NEON, 'HOLDER');
  assert.equal('data' in visibleOther, false);
  assert.equal(visibleOther.detail, other.detail);

  const admin = redactStep(makeStep({ bank: null, kind: 'REPLY' }), ADMIN, 'ADMIN');
  assert.equal(admin.detail, makeStep().detail);
});

const CALLER = { customerId: 'C-118', customerName: 'Rahima Khatun' };

test('summary and unsure mask the account ids of other banks for officers, not for admin', () => {
  const header = makeHeader({
    ...CALLER,
    summary: 'BC-1029 sent 85,000 Tk (TX-7043816) to NB-4471, then DW-0090 under rule NB-C14.',
    // Callers and the LLM also write ids in lower case, with long dashes and in Bangla digits.
    unsure: ['Account DW-0090 is LIMITED', 'nb\u20114471, DW\u20130090 and DW-\u09e6\u09e6\u09ef\u09e6 were not found'],
  });

  const home = redactCaseHeader(header, HOME_BCB, 'HOME');
  assert.equal(home.summary, 'BC-1029 sent 85,000 Tk (TX-7043816) to NB-**71, then DW-**90 under rule NB-C14.');
  assert.deepEqual(home.unsure, ['Account DW-**90 is LIMITED', 'nb-**71, DW-**90 and DW-**\u09ef\u09e6 were not found']);
  assert.equal(home.customerName, 'Rahima Khatun');

  const holder = redactCaseHeader(header, HOLDER_NEON, 'HOLDER');
  assert.equal(holder.summary, 'BC-**29 sent 85,000 Tk (TX-7043816) to NB-4471, then DW-**90 under rule NB-C14.');
  assert.equal(holder.unsure[1].startsWith('nb\u20114471, DW-**90'), true, 'the own id stays as written');

  assert.deepEqual(redactCaseHeader(header, ADMIN, 'ADMIN'), header);
});

test('a HOLDER never reads the name or id of the caller in summary and unsure', () => {
  const header = makeHeader({
    ...CALLER,
    summary: "Rahima's account lost 85,000 Tk; customer C-118 (KHATUN) says she shared no code.",
    unsure: ['rahima khatun did not name the receiver', 'Customer C-1189 reported the same account', 'C\u2011118 called'],
  });
  const holder = redactCaseHeader(header, HOLDER_NEON, 'HOLDER');
  assert.equal(
    holder.summary,
    "the caller's account lost 85,000 Tk; customer the caller (the caller) says she shared no code.",
  );
  assert.deepEqual(holder.unsure, [
    'the caller did not name the receiver',
    'Customer C-1189 reported the same account',
    'the caller called',
  ]);

  const home = redactCaseHeader(header, HOME_BCB, 'HOME');
  assert.equal(home.summary, header.summary);
  assert.deepEqual(home.unsure, header.unsure);
});

test('title and detail of null-bank steps go through the same filter', () => {
  const step = makeStep({
    bank: null,
    kind: 'TRACE',
    title: "Followed Rahima's money from BC-1029",
    detail: 'RAHIMA KHATUN (C-118) paid NB-4471, which paid DW-0090.',
  });

  const home = redactStep(step, HOME_BCB, 'HOME', undefined, CALLER);
  assert.equal(home.title, "Followed Rahima's money from BC-1029");
  assert.equal(home.detail, 'RAHIMA KHATUN (C-118) paid NB-**71, which paid DW-**90.');

  const holder = redactStep(step, HOLDER_NEON, 'HOLDER', undefined, CALLER);
  assert.equal(holder.title, "Followed the caller's money from BC-**29");
  assert.equal(holder.detail, 'the caller (the caller) paid NB-4471, which paid DW-**90.');

  const admin = redactStep(step, ADMIN, 'ADMIN', undefined, CALLER);
  assert.equal(admin.title, step.title);
  assert.equal(admin.detail, step.detail);
});

test('the name filter works on whole words, short names and Bangla names', () => {
  const shown = (customerName: string | null, text: string) =>
    redactCaseHeader(makeHeader({ customerId: null, customerName, summary: null, unsure: [text] }), HOLDER_NEON, 'HOLDER')
      .unsure[0];

  assert.equal(shown('Md. Ali Khan', 'Ali paid Alim, then KHAN paid again'), 'the caller paid Alim, then the caller paid again');
  assert.equal(shown('Jo Li', 'Jo Li paid twice'), 'the caller paid twice');
  // Bangla joins the case ending to the name.
  assert.equal(shown('\u09b0\u09b9\u09bf\u09ae', '\u09b0\u09b9\u09bf\u09ae\u09c7\u09b0 account'), 'the caller\u09c7\u09b0 account');
  for (const name of [null, '', ' ', '-']) assert.equal(shown(name, 'Paid - twice'), 'Paid - twice');
});

test('maskAccount keeps the prefix and last two characters', () => {
  assert.equal(maskAccount('DW-123490'), 'DW-**90');
  assert.equal(maskAccount('BC-100001'), 'BC-**01');
  assert.equal(maskAccount('1234567890'), '**90');
  assert.equal(maskAccount(null), null);
});

test("transfers keep own-bank account ids and mask other banks' ids", () => {
  const transfer = makeTransfer();

  const home = redactTransfer(transfer, HOME_BCB);
  assert.equal(home.fromAccount, 'BC-100001');
  assert.equal(home.toAccount, 'DW-**90');
  assert.equal(home.amount, 85000);
  assert.equal(home.stolenPart, 85000);
  assert.equal(home.hop, 1);

  const holder = redactTransfer(transfer, HOLDER_NEON);
  assert.equal(holder.fromAccount, 'BC-**01');
  assert.equal(holder.toAccount, 'DW-**90');

  const admin = redactTransfer(transfer, ADMIN);
  assert.deepEqual(admin, transfer);

  const own = redactTransfer(makeTransfer({ toBank: 'NEON', toAccount: 'NB-555555' }), HOLDER_NEON);
  assert.equal(own.toAccount, 'NB-555555');
  assert.equal(own.fromAccount, 'BC-**01');
});

test('freezes are full only at the viewer bank (and for admin), otherwise bank, amount and status', () => {
  const freeze = makeFreeze();

  assert.deepEqual(redactFreeze(freeze, HOLDER_NEON), freeze);
  assert.deepEqual(redactFreeze(freeze, ADMIN), freeze);

  const other = redactFreeze(freeze, HOME_BCB);
  assert.deepEqual(other, { bank: 'NEON', amount: 40000, status: 'ACTIVE' });
  assert.equal('accountId' in other, false);
  assert.equal('freezeId' in other, false);
  assert.equal('basis' in other, false);
});

test('linked cases hide cases the viewer cannot open and count the rest', () => {
  const candidates: LinkedCaseCandidate[] = [
    {
      id: 'case-2',
      cityCaseId: 'K-2',
      status: 'OPEN',
      outcome: null,
      openedAt: '2026-12-01T09:30:00.000Z',
      accountId: 'DW-123490',
      accountBank: 'DOEL',
      caseBanks: [
        { bank: 'BCB', role: 'HOLDER' },
        { bank: 'DOEL', role: 'HOME' },
      ],
    },
    {
      id: 'case-3',
      cityCaseId: 'K-3',
      status: 'CLOSED',
      outcome: 'RECOVERED',
      openedAt: '2026-12-01T10:00:00.000Z',
      accountId: 'BC-100001',
      accountBank: 'BCB',
      caseBanks: [{ bank: 'BCB', role: 'HOME' }],
    },
  ];

  const bcb = redactLinkedCases(candidates, HOME_BCB);
  assert.equal(bcb.visible.length, 2);
  assert.equal(bcb.hiddenCount, 0);
  assert.equal(bcb.visible[0].accountId, 'DW-**90');
  assert.equal(bcb.visible[1].accountId, 'BC-100001');

  const neon = redactLinkedCases(candidates, HOLDER_NEON);
  assert.equal(neon.visible.length, 0);
  assert.equal(neon.hiddenCount, 2);

  const admin = redactLinkedCases(candidates, ADMIN);
  assert.equal(admin.visible.length, 2);
  assert.equal(admin.hiddenCount, 0);
  assert.equal(admin.visible[0].accountId, 'DW-123490');
  assert.equal(admin.visible[1].accountId, 'BC-100001');
});

test('redactPhones removes phone keys and phone numbers at any depth', () => {
  const input = {
    owner: 'Rahim',
    phone: '01712345678',
    owner_phone: '+880 1812-345678',
    nested: {
      mobile_number: '01911111111',
      sim_changed: '2026-01-01',
      note: 'Call 01712345678 or +8801912345678 now',
      amount: 85000,
      account_id: 'DW-123490',
      list: [{ whatsapp: '01700000000', text: 'reach 01712345678' }],
      plain: ['no phone here'],
    },
  };
  const clean = redactPhones(input);
  const json = JSON.stringify(clean);

  assert.equal(clean.owner, 'Rahim');
  assert.equal('phone' in clean, false);
  assert.equal('owner_phone' in clean, false);
  assert.equal('mobile_number' in clean.nested, false);
  assert.equal('whatsapp' in clean.nested.list[0], false);
  assert.equal(clean.nested.sim_changed, '2026-01-01');
  assert.equal(clean.nested.amount, 85000);
  assert.equal(clean.nested.account_id, 'DW-123490');
  assert.equal(clean.nested.note, 'Call [redacted] or [redacted] now');
  assert.equal(clean.nested.list[0].text, 'reach [redacted]');
  assert.equal(clean.nested.plain[0], 'no phone here');
  assert.equal(json.includes('01712345678'), false);
  assert.equal(json.includes('1812'), false);
});

test('isPhoneKey matches phone-like field names only', () => {
  for (const key of ['phone', 'phones', 'owner_phone', 'telephone', 'mobile', 'mobile_number', 'msisdn', 'whatsapp']) {
    assert.equal(isPhoneKey(key), true, key);
  }
  for (const key of ['account_id', 'amount', 'owner', 'sim_changed', 'phone_country']) {
    assert.equal(isPhoneKey(key), false, key);
  }
});

test('visibilityNote explains each view and never returns an empty string', () => {
  const home = visibilityNote(HOME_BCB, 'HOME', 'BCB');
  assert.match(home, /BCB/);
  const holder = visibilityNote(HOLDER_NEON, 'HOLDER', 'BCB');
  assert.match(holder, /Customer of BCB/);
  const admin = visibilityNote(ADMIN, 'ADMIN', 'BCB');
  assert.match(admin, /phone numbers/i);
});

test('bankName uses the bank name map and falls back to the id', () => {
  assert.equal(bankName('DOEL'), 'Doel Wallet');
  assert.equal(bankName('NEW', { NEW: 'New Bank' }), 'New Bank');
  assert.equal(bankName('XXX'), 'XXX');
});
