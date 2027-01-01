import { useState } from 'react';
import { api } from './api.ts';
import { formatNumber, formatTime, formatTk, formatUsd } from './format.ts';
import { Link } from './router.tsx';
import type { AdminBank, Officer, UserStatus } from './types.ts';
import { usePolled } from './usePolled.ts';
import {
  Badge,
  Empty,
  ErrorNote,
  Loading,
  RefreshError,
  resultTone,
  statusTone,
  type Tone,
} from './ui.tsx';

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function OverviewPage() {
  const { data, error, loading, reload } = usePolled(() => api.adminOverview(), [], 5_000);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Overview</h1>
          <p className="page-sub">Every run at a glance.</p>
        </div>
        <button type="button" className="btn" onClick={reload}>
          Refresh
        </button>
      </div>

      {loading && !data && <Loading label="Loading overview…" />}
      {error && !data && <ErrorNote message={error} onRetry={reload} />}
      {error && data && <RefreshError message={error} />}
      {data && (
        <>
          <dl className="stats stats-overview">
            <div>
              <dt>Cases</dt>
              <dd>{formatNumber(data.casesByStatus.reduce((sum, row) => sum + row.count, 0))}</dd>
            </div>
            <div>
              <dt>Frozen total</dt>
              <dd>{formatTk(data.frozenTotal)}</dd>
            </div>
            <div>
              <dt>Failures in last run</dt>
              <dd>{data.lastRun ? formatNumber(data.lastRun.failures.total) : '—'}</dd>
            </div>
            <div>
              <dt>LLM cost total</dt>
              <dd>{formatUsd(data.llm.totalUsd)}</dd>
            </div>
          </dl>

          <div className="two-col">
            <section aria-labelledby="status-heading">
              <h2 id="status-heading">Cases by status</h2>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Status</th>
                      <th scope="col" className="num">
                        Cases
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.casesByStatus.map((row) => (
                      <tr key={row.status}>
                        <td>{row.status}</td>
                        <td className="num">{formatNumber(row.count)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section aria-labelledby="outcome-heading">
              <h2 id="outcome-heading">Cases by outcome</h2>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Outcome</th>
                      <th scope="col" className="num">
                        Cases
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.casesByOutcome.map((row) => (
                      <tr key={row.outcome}>
                        <td>{row.outcome}</td>
                        <td className="num">{formatNumber(row.count)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </div>

          <section aria-labelledby="lastrun-heading">
            <h2 id="lastrun-heading">Last run</h2>
            {data.lastRun ? (
              <>
                <p>
                  Run <strong>{data.lastRun.runId}</strong> ·{' '}
                  {formatNumber(data.lastRun.failures.total)} failure
                  {data.lastRun.failures.total === 1 ? '' : 's'}:
                </p>
                <ul className="plain-list">
                  <li>{formatNumber(data.lastRun.failures.steps)} failed steps</li>
                  <li>{formatNumber(data.lastRun.failures.events)} failed events</li>
                  <li>{formatNumber(data.lastRun.failures.llmCalls)} failed LLM calls</li>
                </ul>
                <p>
                  <Link to="/admin/failures">View failures</Link>
                </p>
              </>
            ) : (
              <Empty>No runs have been recorded yet.</Empty>
            )}
          </section>

          <section aria-labelledby="overview-llm-heading">
            <h2 id="overview-llm-heading">LLM cost</h2>
            <p>
              {formatUsd(data.llm.totalUsd)} across {formatNumber(data.llm.calls)} call
              {data.llm.calls === 1 ? '' : 's'}. <Link to="/admin/llm">Per model and per run</Link>
            </p>
          </section>
        </>
      )}
    </div>
  );
}

function officerStatusTone(status: UserStatus): Tone {
  if (status === 'PENDING') return 'unsure';
  if (status === 'SUSPENDED') return 'bad';
  return 'ok';
}

export function OfficersPage() {
  const { data, error, loading, reload } = usePolled(
    async () => {
      const [officers, banks] = await Promise.all([api.adminOfficers(), api.adminBanks()]);
      return { officers, banks };
    },
    [],
    5_000,
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmSuspendId, setConfirmSuspendId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyBankId, setBusyBankId] = useState<string | null>(null);
  const [confirmSuspendBankId, setConfirmSuspendBankId] = useState<string | null>(null);
  const [bankActionError, setBankActionError] = useState<string | null>(null);

  async function setBankStatus(bank: AdminBank, status: AdminBank['status']) {
    setBusyBankId(bank.id);
    setBankActionError(null);
    try {
      await api.setBankStatus(bank.id, status);
      setConfirmSuspendBankId(null);
      reload();
    } catch (err) {
      setBankActionError(messageOf(err, 'Could not update the bank.'));
    } finally {
      setBusyBankId(null);
    }
  }

  async function setStatus(officer: Officer, status: 'APPROVED' | 'SUSPENDED') {
    setBusyId(officer.id);
    setActionError(null);
    try {
      await api.setOfficerStatus(officer.id, status);
      setConfirmSuspendId(null);
      reload();
    } catch (err) {
      setActionError(messageOf(err, 'Could not update the officer.'));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Banks and officers</h1>
          <p className="page-sub">Approve new officers, suspend or reinstate access. Suspension takes effect immediately.</p>
        </div>
        <button type="button" className="btn" onClick={reload}>
          Refresh
        </button>
      </div>

      {loading && !data && <Loading label="Loading banks and officers…" />}
      {error && !data && <ErrorNote message={error} onRetry={reload} />}
      {error && data && <RefreshError message={error} />}

      {data && (
        <>
          <section aria-labelledby="banks-heading">
            <h2 id="banks-heading">Banks</h2>
            <p className="page-sub">Suspending a bank closes only its portal; its cases go on.</p>
            {bankActionError && (
              <p className="form-error" role="alert">
                {bankActionError}
              </p>
            )}
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Bank</th>
                    <th scope="col">Status</th>
                    <th scope="col" className="num">
                      Pending officers
                    </th>
                    <th scope="col" className="num">
                      Approved officers
                    </th>
                    <th scope="col" className="num">
                      Suspended officers
                    </th>
                    <th scope="col" className="num">
                      Cases
                    </th>
                    <th scope="col" className="num">
                      Active freezes
                    </th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {data.banks.map((bank) => (
                    <tr key={bank.id}>
                      <td>
                        {bank.name} <span className="muted mono">{bank.id}</span>
                      </td>
                      <td>
                        <Badge tone={bank.status === 'SUSPENDED' ? 'bad' : 'ok'}>{bank.status}</Badge>
                      </td>
                      <td className="num">{formatNumber(bank.officers.pending)}</td>
                      <td className="num">{formatNumber(bank.officers.approved)}</td>
                      <td className="num">{formatNumber(bank.officers.suspended)}</td>
                      <td className="num">{formatNumber(bank.cases)}</td>
                      <td className="num">{formatNumber(bank.activeFreezes)}</td>
                      <td>
                        <div className="button-row">
                          {bank.status === 'SUSPENDED' ? (
                            <button
                              type="button"
                              className="btn btn-primary"
                              disabled={busyBankId === bank.id}
                              onClick={() => void setBankStatus(bank, 'APPROVED')}
                            >
                              {busyBankId === bank.id ? 'Approving…' : 'Approve bank'}
                            </button>
                          ) : confirmSuspendBankId === bank.id ? (
                            <>
                              <button
                                type="button"
                                className="btn btn-danger"
                                disabled={busyBankId === bank.id}
                                onClick={() => void setBankStatus(bank, 'SUSPENDED')}
                              >
                                {busyBankId === bank.id ? 'Suspending…' : 'Confirm suspend'}
                              </button>
                              <button
                                type="button"
                                className="btn"
                                disabled={busyBankId === bank.id}
                                onClick={() => setConfirmSuspendBankId(null)}
                              >
                                Cancel
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-quiet-danger"
                              onClick={() => {
                                setBankActionError(null);
                                setConfirmSuspendBankId(bank.id);
                              }}
                            >
                              Suspend bank
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section aria-labelledby="officers-heading">
            <h2 id="officers-heading">Officers</h2>
            {actionError && (
              <p className="form-error" role="alert">
                {actionError}
              </p>
            )}
            {data.officers.length === 0 ? (
              <Empty>No officer accounts yet.</Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Name</th>
                      <th scope="col">Email</th>
                      <th scope="col">Bank</th>
                      <th scope="col">Status</th>
                      <th scope="col">Requested (Dhaka)</th>
                      <th scope="col">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.officers.map((officer) => (
                      <tr key={officer.id}>
                        <td>{officer.name}</td>
                        <td>{officer.email}</td>
                        <td>{officer.bankName ?? officer.bank ?? '—'}</td>
                        <td>
                          <Badge tone={officerStatusTone(officer.status)}>{officer.status}</Badge>
                        </td>
                        <td className="nowrap">{formatTime(officer.createdAt)}</td>
                        <td>
                          <div className="button-row">
                            {officer.status === 'PENDING' && (
                              <button
                                type="button"
                                className="btn btn-primary"
                                disabled={busyId === officer.id}
                                onClick={() => void setStatus(officer, 'APPROVED')}
                              >
                                {busyId === officer.id ? 'Approving…' : 'Approve'}
                              </button>
                            )}
                            {officer.status === 'SUSPENDED' && (
                              <button
                                type="button"
                                className="btn btn-primary"
                                disabled={busyId === officer.id}
                                onClick={() => void setStatus(officer, 'APPROVED')}
                              >
                                {busyId === officer.id ? 'Reinstating…' : 'Reinstate'}
                              </button>
                            )}
                            {officer.status === 'APPROVED' &&
                              (confirmSuspendId === officer.id ? (
                                <>
                                  <button
                                    type="button"
                                    className="btn btn-danger"
                                    disabled={busyId === officer.id}
                                    onClick={() => void setStatus(officer, 'SUSPENDED')}
                                  >
                                    {busyId === officer.id ? 'Suspending…' : 'Confirm suspend'}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn"
                                    disabled={busyId === officer.id}
                                    onClick={() => setConfirmSuspendId(null)}
                                  >
                                    Cancel
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className="btn btn-quiet-danger"
                                  onClick={() => {
                                    setActionError(null);
                                    setConfirmSuspendId(officer.id);
                                  }}
                                >
                                  Suspend
                                </button>
                              ))}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

export function FailuresPage() {
  const { data, error, loading, reload } = usePolled(() => api.adminFailures(), [], 10_000);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Failures</h1>
          <p className="page-sub">Failed steps, failed events and failed LLM calls, newest first (up to 100 of each).</p>
        </div>
        <button type="button" className="btn" onClick={reload}>
          Refresh
        </button>
      </div>

      {loading && !data && <Loading label="Loading failures…" />}
      {error && !data && <ErrorNote message={error} onRetry={reload} />}
      {error && data && <RefreshError message={error} />}

      {data && (
        <>
          <section aria-labelledby="failed-steps-heading">
            <h2 id="failed-steps-heading">Failed steps ({data.steps.length})</h2>
            {data.steps.length === 0 ? (
              <Empty>No failed steps.</Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Time (Dhaka)</th>
                      <th scope="col">Case</th>
                      <th scope="col">Kind</th>
                      <th scope="col">Result</th>
                      <th scope="col">Title</th>
                      <th scope="col">Bank</th>
                      <th scope="col">Detail</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.steps.map((step) => (
                      <tr key={step.id}>
                        <td className="nowrap">{formatTime(step.cityAt ?? step.at)}</td>
                        <td>
                          {step.caseId ? (
                            <Link to={`/cases/${step.caseId}`}>{step.cityCaseId ?? step.caseId.slice(0, 8)}</Link>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td>{step.kind}</td>
                        <td>
                          <Badge tone={step.kind === 'ERROR' ? 'bad' : resultTone(step.result)}>
                            {step.result ?? step.kind}
                          </Badge>
                        </td>
                        <td>{step.title}</td>
                        <td>{step.bank ?? '—'}</td>
                        <td className="wrap-text">{step.detail ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section aria-labelledby="failed-events-heading">
            <h2 id="failed-events-heading">Failed events ({data.events.length})</h2>
            {data.events.length === 0 ? (
              <Empty>No failed events.</Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Received (Dhaka)</th>
                      <th scope="col">Run</th>
                      <th scope="col" className="num">
                        Event
                      </th>
                      <th scope="col">Kind</th>
                      <th scope="col" className="num">
                        Attempts
                      </th>
                      <th scope="col">Last error</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.events.map((event) => (
                      <tr key={`${event.runId}-${event.n}`}>
                        <td className="nowrap">{formatTime(event.receivedAt)}</td>
                        <td>{event.cityRunId ?? event.runId}</td>
                        <td className="num">{event.n}</td>
                        <td>{event.kind}</td>
                        <td className="num">{event.attempts}</td>
                        <td className="wrap-text">{event.lastError ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section aria-labelledby="failed-llm-heading">
            <h2 id="failed-llm-heading">Failed LLM calls ({data.llmCalls.length})</h2>
            {data.llmCalls.length === 0 ? (
              <Empty>No failed LLM calls.</Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Time (Dhaka)</th>
                      <th scope="col">Case</th>
                      <th scope="col">Purpose</th>
                      <th scope="col">Model</th>
                      <th scope="col">Error</th>
                      <th scope="col" className="num">
                        Tokens
                      </th>
                      <th scope="col" className="num">
                        Cost
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.llmCalls.map((call) => (
                      <tr key={call.id}>
                        <td className="nowrap">{formatTime(call.at)}</td>
                        <td>
                          {call.caseId ? (
                            <Link to={`/cases/${call.caseId}`}>{call.cityCaseId ?? call.caseId.slice(0, 8)}</Link>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td>{call.purpose}</td>
                        <td>{call.model}</td>
                        <td className="wrap-text">{call.error ?? '—'}</td>
                        <td className="num">
                          {formatNumber(call.inputTokens)} / {formatNumber(call.outputTokens)}
                        </td>
                        <td className="num">{formatUsd(call.costUsd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

export function LlmCostPage() {
  const { data, error, loading, reload } = usePolled(() => api.adminOverview(), [], 5_000);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>LLM cost</h1>
          <p className="page-sub">Every model call, in total, per model and per run.</p>
        </div>
        <button type="button" className="btn" onClick={reload}>
          Refresh
        </button>
      </div>

      {loading && !data && <Loading label="Loading cost…" />}
      {error && !data && <ErrorNote message={error} onRetry={reload} />}
      {error && data && <RefreshError message={error} />}

      {data && (
        <>
          <dl className="stats stats-overview">
            <div>
              <dt>Total cost</dt>
              <dd>{formatUsd(data.llm.totalUsd)}</dd>
            </div>
            <div>
              <dt>Calls</dt>
              <dd>{formatNumber(data.llm.calls)}</dd>
            </div>
          </dl>

          <section aria-labelledby="by-model-heading">
            <h2 id="by-model-heading">Per model</h2>
            {data.llm.byModel.length === 0 ? (
              <Empty>No LLM calls have been recorded yet.</Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Model</th>
                      <th scope="col" className="num">
                        Calls
                      </th>
                      <th scope="col" className="num">
                        Input tokens
                      </th>
                      <th scope="col" className="num">
                        Output tokens
                      </th>
                      <th scope="col" className="num">
                        Cost
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.llm.byModel.map((row) => (
                      <tr key={row.model}>
                        <td>{row.model}</td>
                        <td className="num">{formatNumber(row.calls)}</td>
                        <td className="num">{formatNumber(row.inputTokens)}</td>
                        <td className="num">{formatNumber(row.outputTokens)}</td>
                        <td className="num">{formatUsd(row.costUsd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section aria-labelledby="by-run-heading">
            <h2 id="by-run-heading">Per run</h2>
            {data.llm.byRun.length === 0 ? (
              <Empty>No runs have been recorded yet.</Empty>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Run</th>
                      <th scope="col">Status</th>
                      <th scope="col" className="num">
                        Calls
                      </th>
                      <th scope="col" className="num">
                        Cost
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.llm.byRun.map((row, index) => (
                      <tr key={row.runId ?? `unattributed-${index}`}>
                        <td>{row.cityRunId ?? 'Unattributed'}</td>
                        <td>{row.status ? <Badge tone={statusTone(row.status)}>{row.status}</Badge> : '—'}</td>
                        <td className="num">{formatNumber(row.calls)}</td>
                        <td className="num">{formatUsd(row.costUsd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
