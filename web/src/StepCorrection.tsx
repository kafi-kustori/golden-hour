import { useId, useState, type FormEvent } from 'react';
import { api } from './api.ts';
import { formatTime } from './format.ts';
import type { Correction, Verdict, VisibleStep } from './types.ts';

const MEANING: Record<Verdict, string> = {
  FREEZE: 'FREEZE: hold the money',
  WATCH: 'WATCH: keep an eye on the account',
  LEAVE: 'LEAVE: do nothing',
};
const VERDICTS = Object.keys(MEANING) as Verdict[];

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/** The judged account, or null when this viewer may not read the step. */
function judgedAccount(step: VisibleStep): string | null {
  return step.kind === 'ASSESS' && typeof step.data?.account_id === 'string' ? step.data.account_id : null;
}

/**
 * An account can be judged again later in the case. The server corrects its newest decision, so only that step
 * offers it, and a correction stays with the decision that it was written about.
 */
export function correctionFor(step: VisibleStep, steps: VisibleStep[], corrections: Correction[]) {
  const accountId = judgedAccount(step);
  if (accountId === null) return { correction: null, canCorrect: false };
  const decisions = steps.filter((other) => judgedAccount(other) === accountId);
  const newest = decisions.at(-1);
  const correction = corrections.find((item) => item.accountId === accountId) ?? null;
  const corrected = correction && (decisions.findLast((other) => other.at <= correction.createdAt) ?? newest);
  if (corrected?.id === step.id) return { correction, canCorrect: false };
  return { correction: null, canCorrect: newest?.id === step.id };
}

/** Opening or closing the form removes the focused element, so its replacement takes over the keyboard focus. */
function takeLostFocus(element: HTMLElement | null) {
  if (document.activeElement === document.body) element?.focus();
}

export function StepCorrection({
  step,
  steps,
  caseId,
  corrections,
  onCorrected,
}: {
  step: VisibleStep;
  steps: VisibleStep[];
  caseId: string;
  corrections: Correction[];
  onCorrected: () => Promise<void>;
}) {
  const [form, setForm] = useState<'untouched' | 'open' | 'closed'>('untouched');
  const { correction, canCorrect } = correctionFor(step, steps, corrections);
  const focus = form === 'untouched' ? undefined : takeLostFocus;

  async function finish() {
    await onCorrected();
    setForm('closed');
  }

  if (correction) return <CorrectionNote correction={correction} focus={focus} onRemoved={finish} />;
  if (form === 'open') {
    return <CorrectionForm step={step} caseId={caseId} onSaved={finish} onCancel={() => setForm('closed')} />;
  }
  if (!canCorrect) return null;
  return (
    <button
      type="button"
      className="btn btn-quiet step-correct"
      aria-label={`Mark as wrong: ${String(step.data?.verdict)} for ${judgedAccount(step)}`}
      ref={focus}
      onClick={() => setForm('open')}
    >
      Mark as wrong
    </button>
  );
}

function CorrectionNote({
  correction,
  focus,
  onRemoved,
}: {
  correction: Correction;
  focus: typeof takeLostFocus | undefined;
  onRemoved: () => Promise<void>;
}) {
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    setRemoving(true);
    setError(null);
    try {
      await api.removeCorrection(correction.id);
      await onRemoved();
    } catch (failure) {
      setError(messageOf(failure, 'Could not remove the correction.'));
    } finally {
      setRemoving(false);
    }
  }

  return (
    <div className="step-correction" role="group" aria-label="Correction" tabIndex={-1} ref={focus}>
      <p>
        Marked as wrong, should have been <strong>{correction.shouldBe}</strong>
      </p>
      <p>{correction.reason}</p>
      <p className="muted small">
        {correction.createdByName ?? 'An officer'}, {formatTime(correction.createdAt)} (Dhaka)
      </p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button type="button" className="btn btn-quiet-danger" onClick={() => void remove()} disabled={removing}>
        {removing ? 'Removing…' : 'Remove'}
      </button>
    </div>
  );
}

function CorrectionForm({
  step,
  caseId,
  onSaved,
  onCancel,
}: {
  step: VisibleStep;
  caseId: string;
  onSaved: () => Promise<void>;
  onCancel: () => void;
}) {
  const id = useId();
  const [shouldBe, setShouldBe] = useState<Verdict | ''>('');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || shouldBe === '') return;
    setSaving(true);
    setError(null);
    try {
      await api.addCorrection(caseId, { account_id: judgedAccount(step) ?? '', should_be: shouldBe, reason });
      await onSaved();
    } catch (failure) {
      setError(messageOf(failure, 'Could not save the correction.'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="step-correction" onSubmit={save} aria-label={`Correct the decision about ${judgedAccount(step)}`}>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="field">
        <label htmlFor={`${id}-should-be`}>What should it have been?</label>
        <select
          id={`${id}-should-be`}
          required
          value={shouldBe}
          ref={takeLostFocus}
          onChange={(event) => setShouldBe(event.target.value as Verdict)}
        >
          <option value="" disabled>
            Choose…
          </option>
          {VERDICTS.filter((verdict) => verdict !== step.data?.verdict).map((verdict) => (
            <option key={verdict} value={verdict}>
              {MEANING[verdict]}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor={`${id}-reason`}>Why?</label>
        <textarea
          id={`${id}-reason`}
          required
          rows={3}
          maxLength={500}
          aria-describedby={`${id}-hint`}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
        <p id={`${id}-hint`} className="hint">
          Officers of this bank can read it, and similar cases will use this correction.
        </p>
      </div>
      <div className="button-row">
        <button type="submit" className="btn btn-primary" disabled={saving}>
          {saving ? 'Saving…' : 'Save correction'}
        </button>
        <button type="button" className="btn" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
      </div>
    </form>
  );
}
