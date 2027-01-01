export type LogLevel = 'info' | 'warn' | 'error';

export interface Logger {
  info(msg: string, meta?: unknown): void;
  warn(msg: string, meta?: unknown): void;
  error(msg: string, meta?: unknown): void;
}

export type LogWriter = (line: string) => void;

const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const PHONE = /(?<![0-9])(?:\+?880[\s-]?|0)1[0-9X]{2,3}[\s-]?[0-9X]{6,8}(?![0-9X])/g;
const OTP = /\b(otp|one[-_ ]?time[-_ ]?code|verification code|code|pin)\b(\s*(?:is|:|=)\s*|\s+)([0-9]{4,8})\b/gi;
const TOKEN_ASSIGN = /\b(token|api[_-]?key|secret)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi;
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;
const API_KEY = /\b(?:sk|pk|ghp|gho|tok)[-_][A-Za-z0-9_-]{8,}\b/gi;

export function redactString(text: string): string {
  return text
    .replace(BEARER, 'Bearer [REDACTED]')
    .replace(PHONE, '[REDACTED_PHONE]')
    .replace(OTP, '$1$2[REDACTED]')
    .replace(TOKEN_ASSIGN, '$1$2[REDACTED]')
    .replace(JWT, '[REDACTED_TOKEN]')
    .replace(API_KEY, '[REDACTED_TOKEN]');
}

function isSensitiveKey(key: string): boolean {
  if (/tokens$/i.test(key)) return false; // usage counts, not secrets
  if (/^(key|code|pin|otp)$/i.test(key)) return true;
  return /(token|secret|password|passwd|authorization|api_?key|city_?key|one_?time_?code)/i.test(key);
}

function isOmittedKey(key: string): boolean {
  // Event payloads can carry customer text, files and tokens; never log them.
  return /^(payload|event)$/i.test(key);
}

export function redact(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      ...(value.stack ? { stack: redactString(value.stack) } : {}),
    };
  }
  if (Buffer.isBuffer(value)) return `[Buffer ${value.length}]`;
  if (depth > 8) return '[TRUNCATED]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, seen, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isOmittedKey(k)) out[k] = '[OMITTED]';
    else if (isSensitiveKey(k)) out[k] = '[REDACTED]';
    else out[k] = redact(v, seen, depth + 1);
  }
  return out;
}

export function createLogger(
  write: LogWriter = (line) => process.stdout.write(line + '\n'),
  now: () => Date = () => new Date(),
): Logger {
  const emit = (level: LogLevel, msg: string, meta?: unknown) => {
    const at = now().toISOString();
    const safeMsg = redactString(msg);
    let entry: Record<string, unknown>;
    if (meta === undefined) {
      entry = { at, level, msg: safeMsg };
    } else {
      const safe = redact(meta);
      const extra = safe && typeof safe === 'object' && !Array.isArray(safe)
        ? safe as Record<string, unknown>
        : { meta: safe };
      entry = { ...extra, at, level, msg: safeMsg };
    }
    let line: string;
    try {
      line = JSON.stringify(entry);
    } catch {
      line = JSON.stringify({ at, level, msg: safeMsg, meta: '[UNSERIALIZABLE]' });
    }
    write(line);
  };
  return {
    info: (msg, meta) => emit('info', msg, meta),
    warn: (msg, meta) => emit('warn', msg, meta),
    error: (msg, meta) => emit('error', msg, meta),
  };
}

export const log: Logger = createLogger();
