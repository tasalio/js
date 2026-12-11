import type { Category } from './dispatcher';
import { MAX_FRAME_STRING, MAX_MESSAGE, MAX_STACK_RAW, MAX_STRING, MAX_TAG_VALUE, MAX_TRAIT_VALUE, OTLP_BODY, OTLP_LONG_KEYS, OTLP_LONG_VALUE, OTLP_NAME, OTLP_VALUE, REDACT, REDACT_MIN_BYTES, SENSITIVE, SLACK, type RedactCheck } from './limits';
import { attempt, bytes, cut, isObj, type Props } from './util';

export const FILTERED = '[Filtered]';
/** A span's or log's own identity, which key redaction leaves alone (spec section 19.2). */
export const OWN_IDS = ['user.id', 'session.id', 'device.id'];

/** A path without query and fragment, each id, email or token segment as `*` (spec section 19). */
export const reducePath = (path: string): string =>
  path
    .split(/[?#]/)[0]!
    .split('/')
    .map((s) => {
      const d = attempt(() => decodeURIComponent(s), s);
      return /^\d+$/.test(d) || d.includes('@') || (d.length >= 16 && /\d|^[\da-f-]+$/i.test(d)) ? '*' : s;
    })
    .join('/');

/** A page or screen path in a client: tokens and emails go, short numeric ids stay (spec section 19.4). */
export const reducePage = (path: string): string =>
  path
    .split(/[?#]/)[0]!
    .split('/')
    .map((s) => {
      const d = attempt(() => decodeURIComponent(s), s);
      return d.includes('@') || (d.length >= 16 && /\d|^[\da-f-]+$/i.test(d)) ? '*' : s;
    })
    .join('/');

/** A URL without userinfo, query and fragment, its path reduced. */
export function reduceUrl(url: string, path = reducePath): string {
  const m = /^([a-z][a-z\d+.-]*:\/\/)(?:[^@/?#]*@)?([^/?#]*)(.*)$/is.exec(url);
  return m ? m[1]! + m[2]! + path(m[3]!) : path(url);
}

/** Span attributes that carry a URL or a path, reduced on every span (spec section 19.5). */
export const SPAN_URLS = /* @__PURE__ */ new Map<string, (s: string) => string>([['url.full', reduceUrl], ['http.url', reduceUrl], ['url.path', reducePath], ['http.target', reducePath]]);

const LUHN = [0, 2, 4, 6, 8, 1, 3, 5, 7, 9];
/** Whether the digits of `text`, 13 to 19 of them, pass the check a card number does. */
export function luhn(text: string): boolean {
  const digits = text.replace(/\D/g, '');
  let sum = 0;
  for (let i = 0; i < digits.length; i++) sum += i % 2 ? LUHN[Number(digits[digits.length - 1 - i])]! : Number(digits[digits.length - 1 - i]);
  return digits.length >= 13 && digits.length <= 19 && sum % 10 === 0;
}
const CHECKS: Record<RedactCheck, (m: string, groups: string[], at: number, text: string) => boolean> = {
  credential: (_m, [, g = '']) => /[0-9._~+/=-]/.test(g) || (/[A-Z]/.test(g.slice(1)) && /[a-z]/.test(g)),
  luhn: (m, _groups, at, text) => !/\d\.$/.test(text.slice(0, at)) && !/^\.\d/.test(text.slice(at + m.length)) && luhn(m),
  iban_mod97: (m) => {
    const s = m.replace(/ /g, '');
    if (s.length < 15 || s.length > 34) return false;
    let r = 0;
    for (const ch of s.slice(4) + s.slice(0, 4)) r = (r * (ch > '9' ? 100 : 10) + parseInt(ch, 36)) % 97;
    return r === 1;
  },
};

const LEAD = { scheme: '[A-Za-z][A-Za-z0-9+.-]*', name: '[A-Za-z0-9_.-]*' };
/**
 * A pattern that begins with a run it keeps is run from what follows the run: a backtracking engine would otherwise
 * scan the run again from each of its characters, quadratic in its length. What is replaced is the same.
 */
const RUN = /* @__PURE__ */ REDACT.map(([re, , , lead]) => (lead && re.source.startsWith(`(${LEAD[lead]}`) ? new RegExp(`(${re.source.slice(LEAD[lead].length + 1)}`, re.flags) : re));
/** Whether a URL scheme ends at `at`: a letter, then letters, digits, `+`, `.` and `-`. */
function scheme(text: string, at: number): boolean {
  for (let i = at - 1; i >= 0 && /[A-Za-z0-9+.-]/.test(text[i]!); i--) if (/[A-Za-z]/.test(text[i]!)) return true;
  return false;
}

const seen = new Map<string, string>();
function patterns(text: string): string {
  // A page URL, a plan's name, a route: most short strings come again, so their answer is kept.
  const known = text.length < 256 ? seen.get(text) : undefined;
  if (known !== undefined) return known;
  let out = text;
  REDACT.forEach(([, replace, check, lead], n) => {
    out = out.replace(RUN[n]!, (m: string, ...rest: unknown[]) => {
      const i = rest.findIndex((x) => typeof x === 'number');
      const groups = rest.slice(0, i) as string[];
      const at = rest[i] as number;
      const whole = rest[i + 1] as string;
      if ((check && !CHECKS[check](m, groups, at, whole)) || (lead === 'scheme' && RUN[n] !== REDACT[n]![0] && !scheme(whole, at))) return m;
      return replace.replace('$1', groups[0] ?? '');
    });
  });
  if (text.length < 256) {
    if (seen.size >= 1000) seen.clear();
    seen.set(text, out);
  }
  return out;
}

/** The value patterns of contracts/redact-patterns.json, after the caller's literals (spec section 19.3). */
export function redactText(text: string, literals: readonly string[] = []): string {
  for (const v of literals) if (text.includes(v)) text = text.split(v).join(FILTERED);
  return text.length < REDACT_MIN_BYTES && bytes(text) < REDACT_MIN_BYTES ? text : patterns(text);
}

export type KeyEntry = string | RegExp;

const split = (s: string): string =>
  ` ${s.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[\s_.-]+/).filter(Boolean).join(' ')} `;
const BUILT_IN = /* @__PURE__ */ SENSITIVE.map(split);
const known = new Map<string, boolean>();

/** A key matches an entry when the entry's words appear in it as a run (`user_token`, not `author`), or when a pattern entry matches it (spec section 19.2). */
export function sensitive(key: string, extra: readonly KeyEntry[]): boolean {
  let hit = known.get(key);
  if (hit === undefined) {
    const k = split(key);
    hit = BUILT_IN.some((s) => k.includes(s));
    if (known.size > 2000) known.clear();
    known.set(key, hit);
  }
  if (hit || !extra.length) return hit;
  const k = split(key);
  return extra.some((s) => (typeof s === 'string' ? s.trim() !== '' && k.includes(split(s)) : s.test(key)));
}

export interface Redactor {
  readonly redact: readonly KeyEntry[];
  readonly secrets: readonly string[];
}

/** One string, redacted before it is cut to its limit. */
export const text = (r: Redactor, s: string, limit: number): string => cut(redactText(cut(s, limit + SLACK), r.secrets), limit);

const plain = (v: unknown): v is Props => {
  if (!isObj(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/** Keys and string values of plain data, however nested. */
export function deep(r: Redactor, v: unknown, limit: number, depth = 0): unknown {
  if (typeof v === 'string') return text(r, v, limit);
  if (depth > 8 || typeof v !== 'object' || v === null) return v;
  if (Array.isArray(v)) return v.map((x) => deep(r, x, limit, depth + 1));
  if (!plain(v)) return v;
  const out: Props = {};
  for (const k of Object.keys(v)) out[k] = sensitive(k, r.redact) ? FILTERED : deep(r, v[k], limit, depth + 1);
  return out;
}

type KV = { key: string; value?: Props };

/** OTLP attributes: a sensitive key's value is filtered, every string passes the value patterns. */
function attributes(r: Redactor, list: unknown, urls?: typeof SPAN_URLS): unknown {
  if (!Array.isArray(list)) return list;
  return (list as KV[]).map((a) => {
    if (!isObj(a) || typeof a.key !== 'string' || OWN_IDS.includes(a.key)) return a;
    if (sensitive(a.key, r.redact)) return { key: a.key, value: { stringValue: FILTERED } };
    const s = a.value?.['stringValue'];
    if (typeof s !== 'string') return a;
    const reduce = urls?.get(a.key);
    return { key: a.key, value: { stringValue: text(r, reduce ? reduce(s) : s, OTLP_LONG_KEYS.includes(a.key) ? OTLP_LONG_VALUE : OTLP_VALUE) } };
  });
}

const strings = (r: Redactor, v: unknown, limit: number): unknown => (Array.isArray(v) ? v.map((s) => (typeof s === 'string' ? text(r, s, limit) : s)) : v);

const each = (out: Props, key: string, fn: (v: Props) => Props): void => {
  if (Array.isArray(out[key])) out[key] = (out[key] as unknown[]).map((v) => (isObj(v) ? fn(v) : v));
};

/** A log record or a span, which only a server sends: kept apart so a page does not carry it. */
export function scrubTelemetry(r: Redactor, record: Props, span: boolean): Props {
  const out = { ...record };
  if (typeof out['name'] === 'string') out['name'] = text(r, out['name'], OTLP_NAME);
  if (isObj(out['body'])) out['body'] = typeof out['body']['stringValue'] === 'string' ? { stringValue: text(r, out['body']['stringValue'], OTLP_BODY) } : out['body'];
  out['attributes'] = attributes(r, out['attributes'], span ? SPAN_URLS : undefined);
  each(out, 'events', (e) => ({ ...e, attributes: attributes(r, e['attributes']) }));
  return out;
}

/** Redaction over a whole record, after the before-hook and before the queue (spec section 14). Ids, names, types and frames' files and functions stay. */
export function scrub(r: Redactor, category: Category, record: Props): Props {
  const out = { ...record };
  const on = (o: Props, key: string, limit: number): void => {
    if (typeof o[key] === 'string') o[key] = text(r, o[key] as string, limit);
  };
  if (category === 'event') {
    out['payload'] = deep(r, out['payload'], MAX_STRING);
    out['context'] = deep(r, out['context'], MAX_STRING);
  } else if (category === 'identify') {
    out['$set'] = deep(r, out['$set'], MAX_TRAIT_VALUE);
    out['$set_once'] = deep(r, out['$set_once'], MAX_TRAIT_VALUE);
    for (const k of ['$set', '$set_once']) if (out[k] === undefined) delete out[k];
  } else if (category === 'error') {
    each(out, 'exceptions', (e) => {
      const x = { ...e };
      on(x, 'value', MAX_MESSAGE);
      on(x, 'stack_raw', MAX_STACK_RAW);
      if (Array.isArray(x['stack']))
        x['stack'] = (x['stack'] as Props[]).map((f) => {
          if (!isObj(f) || (f['context_line'] === undefined && f['pre_context'] === undefined)) return f;
          const g = { ...f, pre_context: strings(r, f['pre_context'], MAX_FRAME_STRING), post_context: strings(r, f['post_context'], MAX_FRAME_STRING) };
          on(g, 'context_line', MAX_FRAME_STRING);
          return g;
        });
      return x;
    });
    each(out, 'breadcrumbs', (b) => {
      const x = { ...b };
      on(x, 'message', 1024);
      if (x['data'] !== undefined) x['data'] = deep(r, x['data'], 1024);
      return x;
    });
    if (isObj(out['tags'])) {
      const tags: Props = {};
      for (const [k, v] of Object.entries(out['tags'])) tags[k] = sensitive(k, r.redact) ? FILTERED : typeof v === 'string' ? text(r, v, MAX_TAG_VALUE) : v;
      out['tags'] = tags;
    }
    out['context'] = deep(r, out['context'], MAX_STRING);
    if (out['request'] !== undefined) out['request'] = deep(r, out['request'], OTLP_VALUE);
  }
  return out;
}
