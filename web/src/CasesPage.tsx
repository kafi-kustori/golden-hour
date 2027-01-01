import { useEffect, useState } from 'react';
import { api } from './api.ts';
import { bankLabel, formatConfidence, formatTime, formatTk } from './format.ts';
import { Link } from './router.tsx';
import type { CaseSummary } from './types.ts';
import { usePolled } from './usePolled.ts';
import { Badge, Empty, ErrorNote, Loading, RefreshError, outcomeTone } from './ui.tsx';

const STATUSES = ['OPEN', 'WAITING', 'CLOSED', 'REPLIED', 'FAILED'];

export function CasesPage({ banks }: { banks: Record<string, string> }) {
  const [run, setRun] = useState('');
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');

  useEffect(() => {
    const id = window.setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => window.clearTimeout(id);
  }, [search]);

  const params = new URLSearchParams();
  if (run) params.set('run', run);
  if (status) params.set('status', status);
  if (debouncedSearch) params.set('q', debouncedSearch);
  const query = params.toString();

  const { data: runs } = usePolled(() => api.runs(), [], 15_000);
  const { data: cases, error, loading, reload } = usePolled(() => api.cases(query), [query], 5_000);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Cases</h1>
          <p className="page-sub">Urgent cases and cases with open questions are listed first.</p>
        </div>
        <button type="button" className="btn" onClick={reload}>
          Refresh
        </button>
      </div>

      <div className="filters" role="search">
        <div className="field">
          <label htmlFor="cases-run">Run</label>
          <select id="cases-run" value={run} onChange={(event) => setRun(event.target.value)}>
            <option value="">All runs</option>
            {(runs ?? []).map((item) => (
              <option key={item.id} value={item.id}>
                {item.runId} ({item.status})
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="cases-status">Status</label>
          <select id="cases-status" value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">All statuses</option>
            {STATUSES.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
        </div>
        <div className="field field-grow">
          <label htmlFor="cases-search">Search</label>
          <input
            id="cases-search"
            type="search"
            placeholder="Case id, caller, summary"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
      </div>

      {loading && !cases && <Loading label="Loading cases…" />}
      {error && !cases && <ErrorNote message={error} onRetry={reload} />}
      {error && cases && <RefreshError message={error} />}
      {cases && cases.length === 0 && <Empty>No cases match these filters.</Empty>}
      {cases && cases.length > 0 && (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Cases visible to you, urgent and unsure first</caption>
            <thead>
              <tr>
                <th scope="col">Case</th>
                <th scope="col">Caller</th>
                <th scope="col">Home bank</th>
                <th scope="col">Status</th>
                <th scope="col">Outcome</th>
                <th scope="col" className="num">
                  Stolen
                </th>
                <th scope="col" className="num">
                  Frozen
                </th>
                <th scope="col" className="num">
                  Confidence
                </th>
                <th scope="col">Opened (Dhaka)</th>
              </tr>
            </thead>
            <tbody>
              {cases.map((item: CaseSummary) => (
                <tr key={item.id}>
                  <td>
                    <Link to={`/cases/${item.id}`} className="case-link">
                      {item.cityCaseId ?? item.id.slice(0, 8)}
                    </Link>
                    <div className="badge-row">
                      {item.urgent && <Badge tone="urgent">Urgent</Badge>}
                      {item.unsure.length > 0 && <Badge tone="unsure">Unsure ({item.unsure.length})</Badge>}
                    </div>
                  </td>
                  <td>{item.customerName ?? '—'}</td>
                  <td>{bankLabel(item.homeBank, banks)}</td>
                  <td>
                    <Badge tone={item.status === 'FAILED' ? 'bad' : 'neutral'}>{item.status}</Badge>
                  </td>
                  <td>
                    {item.outcome ? <Badge tone={outcomeTone(item.outcome)}>{item.outcome}</Badge> : '—'}
                  </td>
                  <td className="num">{formatTk(item.stolenAmount)}</td>
                  <td className="num">{formatTk(item.frozenAmount)}</td>
                  <td className="num">{formatConfidence(item.confidence)}</td>
                  <td className="nowrap">{formatTime(item.openedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
