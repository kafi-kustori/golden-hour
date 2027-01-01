import { bankLabel, formatTime } from './format.ts';
import type { VisibleStep } from './types.ts';
import { Badge, Empty, resultTone } from './ui.tsx';

function chipText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.name === 'string') return record.name;
    if (typeof record.id === 'string') return record.id;
  }
  return JSON.stringify(value);
}

function StepItem({ step, banks }: { step: VisibleStep; banks: Record<string, string> }) {
  const documents = step.documents ?? [];
  const evidence = step.evidence ?? [];
  const data = step.data ?? {};
  const hasData = Object.keys(data).length > 0;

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
      {step.bank && <p className="step-bank">Records: {bankLabel(step.bank, banks)}</p>}
      {step.detail && <p className="step-detail">{step.detail}</p>}
      {documents.length > 0 && (
        <div className="chip-row">
          <span className="chip-label">Documents</span>
          {documents.map((doc, index) => (
            <span className="chip" key={`doc-${index}`}>
              {chipText(doc)}
            </span>
          ))}
        </div>
      )}
      {evidence.length > 0 && (
        <div className="chip-row">
          <span className="chip-label">Evidence</span>
          {evidence.map((item, index) => (
            <span className="chip chip-evidence" key={`ev-${index}`}>
              {chipText(item)}
            </span>
          ))}
        </div>
      )}
      {hasData && (
        <details className="step-data">
          <summary>Data</summary>
          <pre>{JSON.stringify(data, null, 2)}</pre>
        </details>
      )}
    </li>
  );
}

export function StepList({ steps, banks }: { steps: VisibleStep[]; banks: Record<string, string> }) {
  if (steps.length === 0) return <Empty>No steps have been recorded yet.</Empty>;
  return (
    <ol className="timeline">
      {steps.map((step) => (
        <StepItem key={step.id} step={step} banks={banks} />
      ))}
    </ol>
  );
}
