import { api } from './api.ts';
import { formatNumber, formatTime, formatTk, formatUsd } from './format.ts';
import { Link } from './router.tsx';
import type { Live, LiveRun, LiveStep } from './types.ts';
import { usePolled } from './usePolled.ts';
import { Badge, Empty, ErrorNote, Loading, RefreshError, resultTone, type Tone } from './ui.tsx';

/** A waiting event older than this means the service is not keeping up with the run. */
const BEHIND_WAITING_SECONDS = 15;

let pending: Promise<Live> | null = null;

/** usePolled drops an answer once it has asked again, so a slow answer is shared instead of asked for twice. */
function loadLive(): Promise<Live> {
  pending ??= api.adminLive().finally(() => {
    pending = null;
  });
  return pending;
}

function runState(run: LiveRun): { label: string; tone: Tone } {
  if (run.status === 'ENDED') return { label: 'Ended', tone: 'muted' };
  if (
    run.actionsOverdue > 0 ||
    (run.oldestWaitingSeconds !== null && run.oldestWaitingSeconds > BEHIND_WAITING_SECONDS)
  ) {
    return { label: 'Behind', tone: 'bad' };
  }
  return { label: 'Keeping up', tone: 'ok' };
}

function waitText(seconds: number | null): string {
  return seconds === null ? '—' : `${formatNumber(seconds)} s`;
}

function durationText(ms: number | null): string {
  return ms === null ? '—' : `${formatNumber(ms)} ms`;
}

function clockText(run: LiveRun): string {
  const parts = [`City time ${formatTime(run.cityTime)}`, `run ends ${formatTime(run.endsAt)}`];
  if (run.secondsPerMinute !== null) parts.push(`${run.secondsPerMinute} s per city minute`);
  return parts.join(' · ');
}

function RunCard({ run }: { run: LiveRun }) {
  const state = runState(run);
  const headingId = `live-run-${run.id}`;
  return (
    <article className="panel" aria-labelledby={headingId}>
      <div className="section-head">
        <h3 id={headingId}>{run.runId}</h3>
        <Badge tone={state.tone}>{state.label}</Badge>
      </div>
      <p className="muted small">{clockText(run)}</p>
      <dl className="stats">
        <div>
          <dt>Events done</dt>
          <dd>
            {formatNumber(run.eventsDone)} of {formatNumber(run.eventsSaved)}
          </dd>
        </div>
        <div>
          <dt>Waiting</dt>
          <dd>{formatNumber(run.eventsWaiting)}</dd>
        </div>
        <div>
          <dt>Oldest wait</dt>
          <dd>{waitText(run.oldestWaitingSeconds)}</dd>
        </div>
        <div>
          <dt>Failing events</dt>
          <dd>{formatNumber(run.eventsFailing)}</dd>
        </div>
        <div>
          <dt>Cases open</dt>
          <dd>{formatNumber(run.casesOpen)}</dd>
        </div>
        <div>
          <dt>Cases closed</dt>
          <dd>{formatNumber(run.casesClosed)}</dd>
        </div>
        <div>
          <dt>Cases replied</dt>
          <dd>{formatNumber(run.casesReplied)}</dd>
        </div>
        <div>
          <dt>Actions pending</dt>
          <dd>{formatNumber(run.actionsPending)}</dd>
        </div>
        <div>
          <dt>Actions overdue</dt>
          <dd>{formatNumber(run.actionsOverdue)}</dd>
        </div>
        <div>
          <dt>Active freezes</dt>
          <dd>{formatNumber(run.freezesActive)}</dd>
        </div>
        <div>
          <dt>Frozen</dt>
          <dd>{formatTk(run.frozenAmount)}</dd>
        </div>
        <div>
          <dt>LLM calls</dt>
          <dd>{formatNumber(run.llmCalls)}</dd>
        </div>
        <div>
          <dt>LLM failed</dt>
          <dd>{formatNumber(run.llmFailed)}</dd>
        </div>
        <div>
          <dt>LLM cost</dt>
          <dd>{formatUsd(run.llmCostUsd)}</dd>
        </div>
        <div>
          <dt>LLM average time</dt>
          <dd>{durationText(run.llmAverageMs)}</dd>
        </div>
      </dl>
    </article>
  );
}

function StepRow({ step }: { step: LiveStep }) {
  return (
    <li className="step">
      <div className="step-head">
        <time className="step-time" dateTime={step.cityAt ?? step.at}>
          {formatTime(step.cityAt ?? step.at)}
        </time>
        <span className="step-kind">{step.kind}</span>
        {step.result && <Badge tone={resultTone(step.result)}>{step.result}</Badge>}
      </div>
      <h3 className="step-title">{step.title}</h3>
      {step.bank && <p className="step-bank">Records: {step.bank}</p>}
      <p className="step-bank">
        Case: <Link to={`/cases/${step.caseId}`}>{step.cityCaseId ?? step.caseId.slice(0, 8)}</Link>
      </p>
    </li>
  );
}

export function LivePage() {
  const { data, error, loading, reload } = usePolled(loadLive, [], 3_000);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Live</h1>
          <p className="page-sub">Whether the service is keeping up with the run happening now.</p>
        </div>
        <button type="button" className="btn" onClick={reload}>
          Refresh
        </button>
      </div>

      {loading && !data && <Loading label="Loading live status…" />}
      {error && !data && <ErrorNote message={error} onRetry={reload} />}
      {error && data && <RefreshError message={error} />}

      {data && (
        <>
          <section aria-labelledby="live-runs-heading">
            <h2 id="live-runs-heading">Runs</h2>
            {data.runs.length === 0 ? (
              <Empty>No runs have been recorded yet.</Empty>
            ) : (
              <div className="two-col">
                {data.runs.map((run) => (
                  <RunCard key={run.id} run={run} />
                ))}
              </div>
            )}
          </section>

          <section aria-labelledby="live-steps-heading">
            <h2 id="live-steps-heading">Latest steps</h2>
            {data.latestSteps.length === 0 ? (
              <Empty>No steps have been recorded yet.</Empty>
            ) : (
              <ol className="timeline">
                {data.latestSteps.map((step) => (
                  <StepRow key={step.id} step={step} />
                ))}
              </ol>
            )}
          </section>
        </>
      )}
    </div>
  );
}
