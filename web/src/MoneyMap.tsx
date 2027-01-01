import { useId } from 'react';
import { bankLabel, formatTk } from './format.ts';
import type { Freeze, Transfer } from './types.ts';
import { isFullFreeze } from './types.ts';
import { Empty, isActiveFreeze } from './ui.tsx';

const BOX_W = 216;
const BOX_H = 72;
const GAP_X = 68;
const GAP_Y = 22;
const PAD = 18;

interface MapNode {
  key: string;
  column: number;
  row: number;
  account: string;
  bank: string | null;
  cashOut: boolean;
  frozen: number;
}

interface MapEdge {
  from: string;
  to: string;
  hop: number;
  amount: number;
  stolenPart: number;
  cashOut: boolean;
}

interface Graph {
  nodes: MapNode[];
  nodeByKey: Map<string, MapNode>;
  edges: MapEdge[];
  columnCount: number;
  width: number;
  height: number;
  otherFreezes: Freeze[];
}

/** A transfer with no receiving account, or to a cash/ATM destination, leaves the banking system. */
export function isCashOut(transfer: Transfer): boolean {
  if (!transfer.toAccount || !transfer.toBank) return true;
  return /\bcash\b|\batm\b|withdraw/i.test(`${transfer.toAccount} ${transfer.toBank}`);
}

export function buildGraph(transfers: Transfer[], freezes: Freeze[]): Graph {
  const edges: MapEdge[] = [];
  const info = new Map<string, { account: string; bank: string | null; cashOut: boolean }>();

  for (const transfer of transfers) {
    // An unknown account has no number and gets a box of its own.
    const fromKey = `node:${transfer.fromNode ?? transfer.ref}`;
    const cashOut = isCashOut(transfer);
    const toKey = cashOut ? `cash:${transfer.ref}` : `node:${transfer.toNode}`;
    if (!info.has(fromKey)) {
      info.set(fromKey, { account: transfer.fromAccount ?? '—', bank: transfer.fromBank, cashOut: false });
    }
    if (!info.has(toKey)) {
      info.set(
        toKey,
        cashOut
          ? { account: 'Cash out', bank: transfer.toBank, cashOut: true }
          : { account: transfer.toAccount ?? '—', bank: transfer.toBank, cashOut: false },
      );
    }
    edges.push({
      from: fromKey,
      to: toKey,
      hop: transfer.hop,
      amount: transfer.amount,
      stolenPart: transfer.stolenPart,
      cashOut,
    });
  }

  // Columns per hop: origins on the left, every other account one column right of where the money first came from.
  // A column is set once, or money that returns to an account would push the boxes off screen.
  const hopValues = transfers.map((transfer) => transfer.hop);
  const baseHop = hopValues.length > 0 ? Math.min(...hopValues) : 1;
  const hasIncoming = new Set(edges.map((edge) => edge.to));
  const depth = new Map<string, number>();
  for (const key of info.keys()) {
    if (!hasIncoming.has(key)) depth.set(key, 0);
  }
  for (const edge of [...edges].sort((a, b) => a.hop - b.hop)) {
    if (!depth.has(edge.from)) depth.set(edge.from, Math.max(0, edge.hop - baseHop));
    if (!depth.has(edge.to)) depth.set(edge.to, depth.get(edge.from)! + 1);
  }

  const columns: string[][] = [];
  for (const key of info.keys()) {
    const column = depth.get(key) ?? 0;
    while (columns.length <= column) columns.push([]);
    columns[column].push(key);
  }

  const frozenByKey = new Map<string, number>();
  const otherFreezes: Freeze[] = [];
  for (const freeze of freezes) {
    if (!isActiveFreeze(freeze.status)) continue;
    if (isFullFreeze(freeze)) {
      // A masked id never equals a full one, so this cannot pick a lookalike.
      const key = [...info].find(([, node]) => node.account === freeze.accountId)?.[0];
      if (key) {
        frozenByKey.set(key, (frozenByKey.get(key) ?? 0) + freeze.amount);
        continue;
      }
    }
    otherFreezes.push(freeze);
  }

  const nodes: MapNode[] = [];
  let maxRows = 0;
  columns.forEach((keys, column) => {
    maxRows = Math.max(maxRows, keys.length);
    keys.forEach((key, row) => {
      const node = info.get(key)!;
      nodes.push({
        key,
        column,
        row,
        account: node.account,
        bank: node.bank,
        cashOut: node.cashOut,
        frozen: frozenByKey.get(key) ?? 0,
      });
    });
  });

  const columnCount = columns.length;
  return {
    nodes,
    nodeByKey: new Map(nodes.map((node) => [node.key, node])),
    edges,
    columnCount,
    width: PAD * 2 + columnCount * BOX_W + Math.max(0, columnCount - 1) * GAP_X,
    height: PAD * 2 + maxRows * BOX_H + Math.max(0, maxRows - 1) * GAP_Y,
    otherFreezes,
  };
}

function nodeX(node: MapNode): number {
  return PAD + node.column * (BOX_W + GAP_X);
}

function nodeY(node: MapNode): number {
  return PAD + node.row * (BOX_H + GAP_Y);
}

export function MoneyMap({
  transfers,
  freezes,
  banks,
}: {
  transfers: Transfer[];
  freezes: Freeze[];
  banks: Record<string, string>;
}) {
  const markerId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const graph = buildGraph(transfers, freezes);

  if (transfers.length === 0) {
    return (
      <div>
        <Empty>No transfers have been recorded on this case yet.</Empty>
        <FreezeNotes freezes={graph.otherFreezes} banks={banks} />
      </div>
    );
  }

  return (
    <div>
      <div className="map-wrap">
        <svg
          width={graph.width}
          height={graph.height}
          viewBox={`0 0 ${graph.width} ${graph.height}`}
          role="img"
          aria-label="Money map"
          aria-describedby={`${markerId}-desc`}
        >
          <desc id={`${markerId}-desc`}>
            {`${transfers.length} transfer${transfers.length === 1 ? '' : 's'} across ${graph.columnCount} column${
              graph.columnCount === 1 ? '' : 's'
            }. Every transfer is listed again in the money trail table below.`}
          </desc>
          <defs>
            <marker
              id={markerId}
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M 0 0 L 10 5 L 0 10 z" className="map-arrow-head" />
            </marker>
          </defs>

          {graph.edges.map((edge, index) => {
            const from = graph.nodeByKey.get(edge.from)!;
            const to = graph.nodeByKey.get(edge.to)!;
            // Money that goes back, or stays in the column, leaves on the left and lower down,
            // so its amount is not printed over the amount that came in.
            const step = to.column - from.column;
            const lane = step > 0 ? BOX_H / 2 : BOX_H - 12;
            const x1 = nodeX(from) + (step > 0 ? BOX_W : 0);
            const y1 = nodeY(from) + lane;
            const x2 = nodeX(to) + (step < 0 ? BOX_W : 0);
            const y2 = nodeY(to) + lane;
            const curve = Math.max(24, Math.abs(x2 - x1) * 0.45);
            const c1 = x1 + (step > 0 ? curve : -curve);
            const c2 = x2 + (step < 0 ? curve : -curve);
            const path = `M ${x1} ${y1} C ${c1} ${y1}, ${c2} ${y2}, ${x2} ${y2}`;
            // In the gap beside the sender, because the middle of a long arrow lies behind a box.
            const midX = x1 + (step > 0 ? GAP_X : -GAP_X) / 2;
            const midY = Math.abs(step) > 1 ? y1 : (y1 + y2) / 2;
            const split = edge.stolenPart !== edge.amount;
            return (
              <g key={`edge-${index}`}>
                <path
                  d={path}
                  className={`map-edge${edge.cashOut ? ' map-edge-cash' : ''}`}
                  markerEnd={`url(#${markerId})`}
                />
                <text x={midX} y={midY - (split ? 4 : 0)} textAnchor="middle" className="map-edge-label">
                  {formatTk(edge.amount)}
                </text>
                {split && (
                  <text x={midX} y={midY + 11} textAnchor="middle" className="map-edge-sub">
                    stolen {formatTk(edge.stolenPart)}
                  </text>
                )}
              </g>
            );
          })}

          {graph.nodes.map((node) => {
            const x = nodeX(node);
            const y = nodeY(node);
            const boxClass = `map-box${node.frozen > 0 ? ' map-box-frozen' : ''}${node.cashOut ? ' map-box-cash' : ''}`;
            return (
              <g key={node.key}>
                <title>
                  {node.cashOut
                    ? 'Cash out: money leaves the banks'
                    : `${node.bank ? bankLabel(node.bank, banks) : 'Bank unknown'} — ${node.account}`}
                </title>
                <rect x={x} y={y} width={BOX_W} height={BOX_H} rx="4" className={boxClass} />
                {node.cashOut ? (
                  <>
                    <text x={x + 12} y={y + 22} className="map-bank">
                      CASH OUT
                    </text>
                    <text x={x + 12} y={y + 42} className="map-cash-text">
                      Leaves the banks
                    </text>
                    <text x={x + 12} y={y + 59} className="map-cash-sub">
                      Cannot be frozen
                    </text>
                  </>
                ) : (
                  <>
                    <text x={x + 12} y={y + 22} className="map-bank">
                      {node.bank ? bankLabel(node.bank, banks).toUpperCase() : 'BANK UNKNOWN'}
                    </text>
                    <text x={x + 12} y={y + 42} className="map-account">
                      {node.account}
                    </text>
                    {node.frozen > 0 && (
                      <text x={x + 12} y={y + 59} className="map-frozen-text">
                        Frozen {formatTk(node.frozen)}
                      </text>
                    )}
                  </>
                )}
              </g>
            );
          })}
        </svg>
      </div>
      <div className="map-legend">
        <span className="legend-item">
          <span className="legend-line" aria-hidden="true" /> Transfer
        </span>
        <span className="legend-item">
          <span className="legend-box legend-frozen" aria-hidden="true" /> Frozen amount
        </span>
        <span className="legend-item">
          <span className="legend-box legend-cash" aria-hidden="true" /> Cash out (leaves the banks)
        </span>
      </div>
      <FreezeNotes freezes={graph.otherFreezes} banks={banks} />
    </div>
  );
}

function FreezeNotes({ freezes, banks }: { freezes: Freeze[]; banks: Record<string, string> }) {
  if (freezes.length === 0) return null;
  return (
    <p className="map-note">
      Frozen elsewhere:{' '}
      {freezes.map((freeze, index) => (
        <span key={index}>
          {index > 0 && '; '}
          {formatTk(freeze.amount)} at {bankLabel(freeze.bank, banks)}
          {isFullFreeze(freeze) ? ` (${freeze.accountId})` : ''} — {freeze.status}
        </span>
      ))}
      .
    </p>
  );
}

export function MoneyTrailTable({ transfers, banks }: { transfers: Transfer[]; banks: Record<string, string> }) {
  if (transfers.length === 0) return null;
  return (
    <div className="table-wrap">
      <table>
        <caption className="sr-only">Money trail, hop by hop</caption>
        <thead>
          <tr>
            <th scope="col" className="num">
              Hop
            </th>
            <th scope="col">From</th>
            <th scope="col">To</th>
            <th scope="col" className="num">
              Amount
            </th>
            <th scope="col" className="num">
              Stolen part
            </th>
            <th scope="col">Reference</th>
          </tr>
        </thead>
        <tbody>
          {transfers.map((transfer, index) => (
            <tr key={`${transfer.ref}-${index}`}>
              <td className="num">{transfer.hop}</td>
              <td>
                {bankLabel(transfer.fromBank, banks)} · <span className="mono">{transfer.fromAccount ?? '—'}</span>
              </td>
              <td>
                {isCashOut(transfer) ? (
                  'Cash out (leaves the banks)'
                ) : (
                  <>
                    {bankLabel(transfer.toBank, banks)} · <span className="mono">{transfer.toAccount ?? '—'}</span>
                  </>
                )}
              </td>
              <td className="num">{formatTk(transfer.amount)}</td>
              <td className="num">{formatTk(transfer.stolenPart)}</td>
              <td className="mono">{transfer.ref}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
