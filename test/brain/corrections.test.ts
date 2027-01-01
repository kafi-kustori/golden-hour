import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyCorrections, type Correction, type Verdict } from '../../src/brain/corrections';
import type { Assessment, Signal } from '../../src/shared/types';

const FAST: Signal = { name: 'most received money left within 60 minutes', weight: 3, note: '' };
const FIRST_TIME: Signal = { name: 'first-time payer tonight', weight: 2, note: '' };
const SIM: Signal = { name: 'SIM changed recently', weight: 1, note: '' };
const REGULAR: Signal = { name: 'this payer paid regularly before', weight: -3, note: '' };
const SHOP: Signal = { name: 'steady business history', weight: -5, note: '' };
const SECOND_LOOK: Signal = { name: 'second look', weight: 2, note: '' };

const NEON = { bank: 'NEON', type: 'PERSONAL' };

function judged(verdict: Verdict, signals: Signal[], account_id = 'NB-2'): Assessment {
  return { account_id, verdict, signals, score: 5, unsure: ['SIM history is not visible'] };
}

function correction(decided: Verdict, should_be: Verdict, signals: Signal[], other: Partial<Correction> = {}): Correction {
  return {
    id: 'c-1', case_id: 'case-1', bank: 'NEON', account_id: 'NB-1', account_type: 'PERSONAL', decided, should_be,
    signals, reason: 'Rent, her landlord confirmed it', created_at: '2027-01-01T10:00:00Z', ...other,
  };
}

const verdictOf = (assessment: Assessment, corrections: Correction[], account = NEON) =>
  applyCorrections(assessment, account, corrections).assessment.verdict;

test('the same account follows the officer, and the change is explained without their words', () => {
  const before = judged('FREEZE', [FAST, FIRST_TIME], 'NB-1');
  const wrong = correction('FREEZE', 'LEAVE', [FAST]);
  const { assessment, used } = applyCorrections(before, NEON, [wrong]);

  assert.equal(used, wrong);
  assert.equal(assessment.verdict, 'LEAVE');
  assert.equal(assessment.score, 5);
  assert.equal(assessment.unsure.length, 2);
  assert.match(assessment.unsure[1], /NB-1 is judged LEAVE, because an officer of its bank corrected .* alone say FREEZE/);
  assert.equal(assessment.unsure[1].includes('landlord'), false, 'other banks on the case read this too');
  assert.equal(before.verdict, 'FREEZE', 'the input is not changed');
});

test('a correction counts only at its own bank and for the verdict that was wrong', () => {
  const before = judged('FREEZE', [FAST, FIRST_TIME], 'NB-1');
  for (const other of [{ bank: 'DOEL' }, { decided: 'WATCH' as const }]) {
    const result = applyCorrections(before, NEON, [correction('FREEZE', 'LEAVE', [FAST, FIRST_TIME], other)]);
    assert.equal(result.assessment, before);
    assert.equal(result.used, null);
  }
});

test('a milder correction moves a similar account one step, unless it looks worse', () => {
  const wrong = correction('FREEZE', 'LEAVE', [FAST, FIRST_TIME]);
  const { assessment } = applyCorrections(judged('FREEZE', [FAST, FIRST_TIME]), NEON, [wrong]);
  assert.equal(assessment.verdict, 'WATCH');
  assert.match(assessment.unsure[1], /NB-2 is judged WATCH, one step from FREEZE, .* similar account NB-1 should have been LEAVE/);

  assert.equal(verdictOf(judged('FREEZE', [FAST, FIRST_TIME, REGULAR]), [wrong]), 'WATCH', 'more honest is fine');
  assert.equal(verdictOf(judged('FREEZE', [FAST, FIRST_TIME, SIM]), [wrong]), 'FREEZE', 'one more suspicious signal');
  assert.equal(verdictOf(judged('FREEZE', [FAST, FIRST_TIME]), [wrong], { bank: 'NEON', type: 'AGENT' }), 'FREEZE');
  assert.equal(verdictOf(judged('FREEZE', [FAST, FIRST_TIME]), [wrong], { bank: 'NEON', type: 'personal' }), 'WATCH');
});

test('a stricter correction needs every suspicious signal again and no extra honest one', () => {
  const wrong = correction('LEAVE', 'FREEZE', [FIRST_TIME]);
  assert.equal(verdictOf(judged('LEAVE', [FIRST_TIME, SIM]), [wrong]), 'WATCH');
  assert.equal(verdictOf(judged('LEAVE', [SIM]), [wrong]), 'LEAVE');
  assert.equal(verdictOf(judged('LEAVE', [FIRST_TIME, REGULAR]), [wrong]), 'LEAVE');
  assert.equal(verdictOf(judged('LEAVE', [SIM]), [correction('LEAVE', 'FREEZE', [])]), 'LEAVE', 'nothing to compare with');
});

test('a similar account is frozen only within the limits of the scoring itself', () => {
  const wrong = correction('WATCH', 'FREEZE', [FIRST_TIME]);
  assert.equal(verdictOf(judged('WATCH', [FIRST_TIME, SIM]), [wrong]), 'FREEZE');
  assert.equal(verdictOf(judged('WATCH', [FIRST_TIME]), [wrong]), 'WATCH', 'one signal is not enough');
  assert.equal(verdictOf(judged('WATCH', [FIRST_TIME, SECOND_LOOK]), [wrong]), 'WATCH', 'an opinion is not a second signal');

  const shop = correction('WATCH', 'FREEZE', [FAST, FIRST_TIME, SHOP]);
  assert.equal(verdictOf(judged('WATCH', [FAST, FIRST_TIME, SHOP]), [shop]), 'WATCH', 'an established shop');
});

test('the newest correction wins, but the same account goes before a similar one', () => {
  const old = correction('WATCH', 'LEAVE', [FAST, FIRST_TIME]);
  const recent = correction('WATCH', 'FREEZE', [FAST, FIRST_TIME], { account_id: 'NB-3', created_at: new Date('2027-01-01T12:00:00Z') });
  assert.equal(verdictOf(judged('WATCH', [FAST, FIRST_TIME]), [old, recent]), 'FREEZE');
  assert.equal(verdictOf(judged('WATCH', [FAST, FIRST_TIME], 'NB-1'), [old, recent]), 'LEAVE');
});
