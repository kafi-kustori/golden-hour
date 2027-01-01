import { api } from './api.ts';
import { bankLabel, formatNumber, formatTime, formatTk, formatUsd } from './format.ts';
import { Link } from './router.tsx';
import type { Live, LiveRun, LiveStep } from './types.ts';
import { usePolled } from './usePolled.ts';
import { Badge, Empty, ErrorNote, Loading, RefreshError, resultTone } from './ui.tsx';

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

function runState(run: LiveRun): { label: string; tone: 'ok' | 'bad' | 'neutral' } {
  if (run.status === 'ENDED') return { label: 'Ended', tone: 'neutral' };
  const waitsTooLong = run.oldestWaitingSeconds !== null && run.oldestWaitingSeconds > BEHIND_WAITING_SECONDS;
  if (waitsTooLong || run.actionsOverdue > 0) return { label: 'Behind', tone: 'bad' };
  return { label: 'Keeping up', tone: 'ok' };
}

function clockText(run: LiveRun): string {
  const parts = [`City time ${formatTime(run.cityTime)}`, `ends ${formatTime(run.endsAt)}`];
  if (run.secondsPerMinute !== null) parts.push(`${run.secondsPerMinute} s per city minute`);
  return parts.join(' · ');
}

function countOf(count: number, noun: string): string {
  return `${formatNumber(count)} ${noun}${count === 1 ? '' : 's'}`;
}

function llmText(run: LiveRun): string {
  const calls = `${countOf(run.llmCalls, 'call')}, ${formatNumber(run.llmFailed)} failed`;
  return run.llmAverageMs === null ? calls : `${calls}, ${formatNumber(run.llmAverageMs)} ms on average`;
}

function Stat({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        {value}
        <p className="hint">{note}</p>
      </dd>
    </div>
  );
}

function RunCard({ run }: { run: LiveRun }) {
  const state = runState(run);
  const headingId = `live-run-${run.id}`;
  return (
    <article className="panel" aria-labelledby={headingId}>
      <div className="section-head">
        <h3 id={headingId}>Run {run.runId}</h3>
        <span className={`outcome-value outcome-${state.tone}`}>{state.label}</span>
      </div>
      <p className="muted small">{clockText(run)}</p>
      <dl className="stats">
        <Stat
          label="Events waiting"
          value={formatNumber(run.eventsWaiting)}
          note={run.oldestWaitingSeconds === null ? 'nothing waits' : `oldest ${formatNumber(run.oldestWaitingSeconds)} s`}
        />
        <Stat
          label="Events done"
          value={`${formatNumber(run.eventsDone)} of ${formatNumber(run.eventsSaved)}`}
          note={`${formatNumber(run.eventsFailing)} failing`}
        />
        <Stat
          label="Actions pending"
          value={formatNumber(run.actionsPending)}
          note={`${formatNumber(run.actionsOverdue)} overdue`}
        />
        <Stat
          label="Cases open"
          value={formatNumber(run.casesOpen)}
          note={`${formatNumber(run.casesClosed)} closed, ${formatNumber(run.casesReplied)} replied`}
        />
        <Stat label="Frozen" value={formatTk(run.frozenAmount)} note={countOf(run.freezesActive, 'active freeze')} />
        <Stat label="LLM cost" value={formatUsd(run.llmCostUsd)} note={llmText(run)} />
      </dl>
    </article>
  );
}

function StepRow({ step, banks }: { step: LiveStep; banks: Record<string, string> }) {
  return (
    <li className="step">
      <div className="step-head">
        <time className="step-time" dateTime={step.cityAt ?? step.at}>
          {formatTime(step.cityAt ?? step.at)}
        </time>
        <Link to={`/cases/${step.caseId}`} className="case-link">
          {step.cityCaseId ?? step.caseId.slice(0, 8)}
        </Link>
        <span className="step-kind">{step.kind}</span>
        {step.result && <Badge tone={resultTone(step.result)}>{step.result}</Badge>}
      </div>
      <h3 className="step-title">{step.title}</h3>
      {step.bank && <p className="step-bank">Records: {bankLabel(step.bank, banks)}</p>}
    </li>
  );
}

export function LivePage({ banks }: { banks: Record<string, string> }) {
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
                  <StepRow key={step.id} step={step} banks={banks} />
                ))}
              </ol>
            )}
          </section>
        </>
      )}
    </div>
  );
}
