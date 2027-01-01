import { api } from './api.ts';
import { bankLabel } from './format.ts';
import type { LibraryDocument } from './types.ts';
import { usePolled } from './usePolled.ts';
import { Empty, ErrorNote, Loading, RefreshError } from './ui.tsx';

function issuerLabel(doc: LibraryDocument, banks: Record<string, string>): string {
  return doc.issuer.toUpperCase() === 'CITY' ? 'City library' : bankLabel(doc.issuer, banks);
}

export function DocumentsPage({ banks }: { banks: Record<string, string> }) {
  const { data, error, loading, reload } = usePolled(() => api.documents(), []);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Documents</h1>
          <p className="page-sub">Your bank's documents and the City library. Read only.</p>
        </div>
        <button type="button" className="btn" onClick={reload}>
          Refresh
        </button>
      </div>

      {loading && !data && <Loading label="Loading documents…" />}
      {error && !data && <ErrorNote message={error} onRetry={reload} />}
      {error && data && <RefreshError message={error} />}
      {data && data.length === 0 && <Empty>No documents are available for your bank yet.</Empty>}
      {data && data.length > 0 && (
        <ul className="doc-list">
          {data.map((doc) => (
            <li key={doc.id} className="doc">
              <h2 className="doc-title">{doc.title}</h2>
              <p className="doc-meta">
                {issuerLabel(doc, banks)} · Effective {doc.effective} · <span className="mono">{doc.id}</span>
              </p>
              <p className="doc-body">{doc.body}</p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
