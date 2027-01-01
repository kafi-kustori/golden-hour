import { useState } from 'react';
import { api } from './api.ts';
import { FreezesTable } from './FreezesTable.tsx';
import { usePolled } from './usePolled.ts';
import { Empty, ErrorNote, Loading, RefreshError } from './ui.tsx';

export function FreezesPage({ banks }: { banks: Record<string, string> }) {
  const [run, setRun] = useState('');
  const query = run ? `run=${encodeURIComponent(run)}` : '';
  const { data: runs } = usePolled(() => api.runs(), [], 15_000);
  const { data: freezes, error, loading, reload } = usePolled(() => api.freezes(query), [query], 5_000);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Freezes</h1>
          <p className="page-sub">The freezes you may see for the selected run.</p>
        </div>
        <button type="button" className="btn" onClick={reload}>
          Refresh
        </button>
      </div>

      <div className="filters">
        <div className="field">
          <label htmlFor="freezes-run">Run</label>
          <select id="freezes-run" value={run} onChange={(event) => setRun(event.target.value)}>
            <option value="">All runs</option>
            {(runs ?? []).map((item) => (
              <option key={item.id} value={item.id}>
                {item.runId} ({item.status})
              </option>
            ))}
          </select>
        </div>
      </div>

      {loading && !freezes && <Loading label="Loading freezes…" />}
      {error && !freezes && <ErrorNote message={error} onRetry={reload} />}
      {error && freezes && <RefreshError message={error} />}
      {freezes && freezes.length === 0 && <Empty>No freezes to show for this run.</Empty>}
      {freezes && freezes.length > 0 && <FreezesTable freezes={freezes} banks={banks} />}
    </div>
  );
}
