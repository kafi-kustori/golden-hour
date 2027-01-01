import { api } from './api.ts';
import { bankLabel, formatConfidence, formatTime, formatTk, formatUsd } from './format.ts';
import { FreezesTable } from './FreezesTable.tsx';
import { MoneyMap, MoneyTrailTable } from './MoneyMap.tsx';
import { Link } from './router.tsx';
import { StepList } from './Timeline.tsx';
import type { CaseDetail, CaseRole } from './types.ts';
import { usePolled } from './usePolled.ts';
import { Badge, Empty, ErrorNote, Loading, RefreshError, outcomeTone } from './ui.tsx';

function roleLabel(role: CaseRole): string {
  if (role === 'ADMIN') return 'Admin view';
  if (role === 'HOME') return 'Home bank view';
  return 'Receiving bank view';
}

function caseStatusTone(status: string): 'bad' | 'unsure' | 'neutral' {
  if (status === 'FAILED') return 'bad';
  if (status === 'WAITING') return 'unsure';
  return 'neutral';
}

export function CasePage({
  caseId,
  banks,
  backTo,
}: {
  caseId: string;
  banks: Record<string, string>;
  backTo: string;
}) {
  const { data, error, loading, reload, refresh } = usePolled(() => api.caseDetail(caseId), [caseId], 5_000);

  if (loading && !data) return <Loading label="Loading case…" />;
  if (error && !data) {
    return (
      <div className="page">
        <p>
          <Link to={backTo} className="back-link">
            ← Back to cases
          </Link>
        </p>
        <ErrorNote message={error} onRetry={reload} />
      </div>
    );
  }
  if (!data) return null;

  return (
    <CaseView data={data} banks={banks} backTo={backTo} refreshError={error} onCorrected={refresh} />
  );
}

function CaseView({
  data,
  banks,
  backTo,
  refreshError,
  onCorrected,
}: {
  data: CaseDetail;
  banks: Record<string, string>;
  backTo: string;
  refreshError: string | null;
  onCorrected: () => Promise<void>;
}) {
  const hiddenMessages = data.role === 'HOLDER';
  const caseLabel = data.cityCaseId ?? data.id.slice(0, 8);

  return (
    <article className="page case-page">
      <p>
        <Link to={backTo} className="back-link">
          ← Back to cases
        </Link>
      </p>

      {refreshError && <RefreshError message={refreshError} />}

      <header className="case-head">
        <div className="case-title-row">
          <h1>Case {caseLabel}</h1>
          <div className="badge-row">
            {data.urgent && <Badge tone="urgent">Urgent</Badge>}
            <Badge tone={caseStatusTone(data.status)}>{data.status}</Badge>
            <Badge>{roleLabel(data.role)}</Badge>
          </div>
        </div>

        <div className="case-topline">
          <div className="outcome-block">
            <span className="label">Outcome</span>
            <span className={`outcome-value outcome-${outcomeTone(data.outcome)}`}>
              {data.outcome ?? 'No outcome yet'}
            </span>
          </div>
          <dl className="stats stats-case">
            <div>
              <dt>Reported</dt>
              <dd>{formatTk(data.claimedAmount)}</dd>
            </div>
            <div>
              <dt>Stolen</dt>
              <dd>{formatTk(data.stolenAmount)}</dd>
            </div>
            <div>
              <dt>Frozen</dt>
              <dd className={data.frozenAmount > 0 ? 'num-frozen' : undefined}>{formatTk(data.frozenAmount)}</dd>
            </div>
            <div>
              <dt>Confidence</dt>
              <dd>{formatConfidence(data.confidence)}</dd>
            </div>
          </dl>
        </div>

        <p className="meta-line">
          Caller: <strong>{data.customerName ?? '—'}</strong>
          {data.customerId && (
            <>
              {' '}
              · Customer ID <span className="mono">{data.customerId}</span>
            </>
          )}{' '}
          · Home bank: {bankLabel(data.homeBank, banks)} · Opened {formatTime(data.openedAt)} (Dhaka)
        </p>
      </header>

      <section className="visibility" aria-labelledby="visibility-heading">
        <h2 id="visibility-heading">What you can see</h2>
        <p>{data.visibility}</p>
      </section>

      {data.summary && (
        <section aria-labelledby="summary-heading">
          <h2 id="summary-heading">Summary</h2>
          <p className="prose">{data.summary}</p>
        </section>
      )}

      <section className="unsure-panel" aria-labelledby="unsure-heading">
        <h2 id="unsure-heading">What we were unsure about</h2>
        {data.unsure.length === 0 ? (
          <p className="muted">Nothing was flagged as uncertain.</p>
        ) : (
          <ul className="unsure-list">
            {data.unsure.map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="map-heading">
        <h2 id="map-heading">Money map</h2>
        <MoneyMap transfers={data.transfers} freezes={data.freezes} banks={banks} />
      </section>

      {data.transfers.length > 0 && (
        <section aria-labelledby="trail-heading">
          <h2 id="trail-heading">Money trail</h2>
          <MoneyTrailTable transfers={data.transfers} banks={banks} />
        </section>
      )}

      <section aria-labelledby="timeline-heading">
        <div className="section-head">
          <h2 id="timeline-heading">Timeline</h2>
          <span className="muted small">City time, Asia/Dhaka · oldest first</span>
        </div>
        <StepList
          steps={data.steps}
          banks={banks}
          caseId={data.id}
          corrections={data.corrections}
          onCorrected={onCorrected}
        />
      </section>

      <section aria-labelledby="messages-heading">
        <h2 id="messages-heading">What we told the caller and the bank</h2>
        <div className="message-grid">
          <div>
            <h3>Message to the caller</h3>
            {hiddenMessages ? (
              <p className="muted">Hidden for a receiving bank.</p>
            ) : data.messageToCaller ? (
              <p className="message-text">{data.messageToCaller}</p>
            ) : (
              <p className="muted">No message recorded.</p>
            )}
          </div>
          <div>
            <h3>Report to the bank</h3>
            {hiddenMessages ? (
              <p className="muted">Hidden for a receiving bank.</p>
            ) : data.reportToBank ? (
              <p className="message-text">{data.reportToBank}</p>
            ) : (
              <p className="muted">No report recorded.</p>
            )}
          </div>
        </div>
      </section>

      <section aria-labelledby="freezes-heading">
        <h2 id="freezes-heading">Freezes</h2>
        {data.freezes.length === 0 ? <Empty>No freezes on this case.</Empty> : <FreezesTable freezes={data.freezes} banks={banks} />}
      </section>

      <section aria-labelledby="links-heading">
        <h2 id="links-heading">Linked cases</h2>
        {data.linkedCases.length === 0 ? (
          <Empty>{data.linkedHiddenCount > 0 ? 'No linked cases are visible to you.' : 'No linked cases.'}</Empty>
        ) : (
          <ul className="link-list">
            {data.linkedCases.map((linked, index) => (
              <li key={`${linked.id}-${index}`}>
                <Link to={`/cases/${linked.id}`}>{linked.cityCaseId ?? linked.id.slice(0, 8)}</Link>{' '}
                <Badge>{linked.status}</Badge>{' '}
                {linked.outcome && <Badge tone={outcomeTone(linked.outcome)}>{linked.outcome}</Badge>}{' '}
                {linked.accountId && (
                  <span className="muted">
                    Shared account <span className="mono">{linked.accountId}</span>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        {data.linkedHiddenCount > 0 && (
          <p className="muted">
            {data.linkedHiddenCount} other linked case{data.linkedHiddenCount === 1 ? ' is' : 's are'} not visible to
            your bank.
          </p>
        )}
      </section>

      <footer className="case-footer">
        <section aria-labelledby="llm-heading">
          <h2 id="llm-heading">LLM cost</h2>
          <p>
            <strong className="llm-number">{formatUsd(data.llm.costUsd)}</strong>{' '}
            <span className="muted">
              across {data.llm.calls} call{data.llm.calls === 1 ? '' : 's'}
            </span>
          </p>
        </section>
        <p className="muted small">
          Last updated {formatTime(data.updatedAt)} (Dhaka)
          {data.closedAt ? ` · Closed ${formatTime(data.closedAt)} (Dhaka)` : ''}
        </p>
      </footer>
    </article>
  );
}
