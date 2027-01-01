import { bankLabel, formatTime, formatTk } from './format.ts';
import type { Freeze } from './types.ts';
import { isFullFreeze } from './types.ts';
import { Badge, freezeTone } from './ui.tsx';

export function FreezesTable({ freezes, banks }: { freezes: Freeze[]; banks: Record<string, string> }) {
  const hasLimited = freezes.some((freeze) => !isFullFreeze(freeze));
  return (
    <>
      <div className="table-wrap">
        <table>
          <caption className="sr-only">Freezes</caption>
          <thead>
            <tr>
              <th scope="col">Bank</th>
              <th scope="col">Account</th>
              <th scope="col" className="num">
                Amount
              </th>
              <th scope="col">Status</th>
              <th scope="col">Kind</th>
              <th scope="col">Basis</th>
              <th scope="col">Freeze ID</th>
              <th scope="col">Expires (Dhaka)</th>
              <th scope="col">Updated (Dhaka)</th>
            </tr>
          </thead>
          <tbody>
            {freezes.map((freeze, index) => {
              const full = isFullFreeze(freeze);
              return (
                <tr key={full ? freeze.freezeId : `limited-${index}`}>
                  <td>{bankLabel(freeze.bank, banks)}</td>
                  <td>{full ? <span className="mono">{freeze.accountId}</span> : <span className="muted">Not shown</span>}</td>
                  <td className="num">{formatTk(freeze.amount)}</td>
                  <td>
                    <Badge tone={freezeTone(freeze.status)}>{freeze.status}</Badge>
                  </td>
                  <td>{full ? (freeze.kind ?? '—') : '—'}</td>
                  <td>{full ? (freeze.basis ?? '—') : '—'}</td>
                  <td className="mono">{full ? freeze.freezeId : '—'}</td>
                  <td className="nowrap">{full ? formatTime(freeze.expiresAt) : '—'}</td>
                  <td className="nowrap">{full ? formatTime(freeze.updatedAt) : '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {hasLimited && (
        <p className="muted small">
          Freezes held at other banks are shown as bank, amount and status only.
        </p>
      )}
    </>
  );
}
