import type { Pattern } from './options';
import { newTrace, type Trace } from './scope';
import { validId } from './traits';
import { attempt, fnv, hex, str } from './util';

export function parseTraceparent(v: unknown): Trace | undefined {
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(str(Array.isArray(v) ? v[0] : v).trim());
  if (!m || /^0+$/.test(m[1]!) || /^0+$/.test(m[2]!)) return undefined;
  return { t: m[1]!, s: m[2]!, sampled: (parseInt(m[3]!, 16) & 1) === 1 };
}

export const traceparent = (t: Trace, span = t.s): string => `00-${t.t}-${span}-${t.sampled === false ? '00' : '01'}`;

/** The sampled flag a new root gets: deterministic by trace id (spec section 18). */
export const rootSampled = (t: Trace, rate: number): boolean => rate >= 1 || (rate > 0 && fnv(t.t) < rate);

/** Decides a root that has no sampled flag yet; below rate 1 its OpenTelemetry threshold goes in `tracestate` (spec section 10.2). */
export function sample(t: Trace, rate: number): Trace {
  if (t.sampled !== undefined) return t;
  t.sampled = rootSampled(t, rate);
  if (rate > 0 && rate < 1) t.ts = `ot=th:${((2 - rate) * 2 ** 56).toString(16).slice(1).replace(/0+$/, '')}`;
  return t;
}

export function parseBaggage(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of str(Array.isArray(v) ? v.join(',') : v ?? '').split(',')) {
    const [k, ...rest] = part.split(';')[0]!.split('=');
    if (k && rest.length) {
      try {
        out[k.trim()] = decodeURIComponent(rest.join('=').trim());
      } catch {
        // an unreadable member is skipped
      }
    }
  }
  return out;
}

export function cookie(header: unknown, name: string): string | undefined {
  for (const part of str(Array.isArray(header) ? header.join(';') : header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * Identity and trace from an incoming request (spec section 4.4): `traceparent` and `baggage`, or the
 * `tsl_did` and `tsl_ses` cookies of a full page load when there is no baggage.
 */
export function fromHeaders(get: (name: string) => unknown, warn: (m: string) => void): { trace: Trace; device?: string; session?: string } {
  const parent = parseTraceparent(get('traceparent'));
  const bag = parseBaggage(get('baggage'));
  let device: unknown = bag['tasalio.device_id'];
  let session: unknown = bag['tasalio.session_id'];
  if (device === undefined && session === undefined) {
    const cookies = get('cookie');
    device = cookie(cookies, 'tsl_did');
    session = cookie(cookies, 'tsl_ses')?.split('.')[0];
  }
  const out: { trace: Trace; device?: string; session?: string } = { trace: parent ? { t: parent.t, s: hex(8), p: parent.s, sampled: parent.sampled } : newTrace() };
  for (const [k, v] of [['device', device], ['session', session]] as const) {
    if (v === undefined) continue;
    const id = validId(v);
    if (id) out[k] = id;
    else warn(`an incoming ${k} id "${str(v).slice(0, 40)}" is not an id and was ignored`);
  }
  return out;
}

/**
 * Same origin by default in a browser; nothing by default on a server. A string is a host, matching it and its
 * subdomains; a regular expression is tested against the whole URL (spec section 4.4).
 */
export function propagates(url: string, targets: readonly Pattern[], origin?: string): boolean {
  try {
    const u = new URL(url, origin);
    if (origin && !targets.length) return u.origin === new URL(origin).origin;
    return targets.some((p) => {
      if (typeof p !== 'string') return attempt(() => p.test(u.href), false);
      const want = p.toLowerCase();
      return [u.hostname, u.host].some((h) => h === want || h.endsWith(`.${want}`));
    });
  } catch {
    return false;
  }
}

/** The SDK's `tasalio.*` baggage members, or `''` with no identity to carry. */
export const baggage = (ids: Record<string, string | undefined>): string =>
  Object.entries(ids)
    .flatMap(([k, v]) => (v ? [`tasalio.${k}=${encodeURIComponent(v)}`] : []))
    .join(',');

/** The app's own baggage keeps its members, and the SDK's replace any `tasalio.*` it had: one header (spec section 4.4). */
export const mergeBaggage = (app: unknown, ours: string): string =>
  [...str(app ?? '').split(',').map((p) => p.trim()).filter((p) => p && !p.startsWith('tasalio.')), ours].filter(Boolean).join(',');
