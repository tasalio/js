import type { Decision } from './decide';
import type { Reply, Route } from './dispatcher';
import { isObj } from './util';

/** OTLP's own answers (spec section 15.3). */
export function decide(r: Reply): Decision {
  const s = r.status;
  if (s >= 200 && s < 300) return { action: 'drop', wait: 0, code: 'ok' };
  if (s === 0 || s === 429 || s === 502 || s === 503 || s === 504) return { action: 'retry', wait: 0, code: s ? `http_${s}` : 'network' };
  if (s === 413) return { action: 'split', wait: 0, code: 'http_413' };
  // A monthly cap, a full disk or a key without the otlp scope: each ends or costs nothing to ask again (spec section 15.3).
  if (s === 403) return { action: 'hold', wait: 3600, code: 'http_403' };
  return { action: s === 401 ? 'shutdown' : 'drop', wait: 0, code: `http_${s}` };
}

/** A route of OTLP JSON log records under one resource and scope, both already JSON. */
export const logsRoute = (path: string, resource: string, scope: string): Route => ({
  path,
  cats: ['log'],
  max: 1000,
  q: [],
  otlp: {
    wrap: (parts) => `{"resourceLogs":[{"resource":${resource},"scopeLogs":[{"scope":${scope},"logRecords":[${parts}]}]}]}`,
    decide,
    rejected: rejected('rejectedLogRecords'),
  },
});

export const rejected =
  (key: string) =>
  (body: unknown): number => {
    const p = isObj(body) ? (body['partialSuccess'] ?? body['partial_success']) : undefined;
    return isObj(p) ? Number(p[key] ?? 0) || 0 : 0;
  };
