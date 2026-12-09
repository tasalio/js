import { expect } from 'vitest';
import config from '../spec/fixtures/config.json';
import consent from '../spec/fixtures/consent.json';
import heartbeats from '../spec/fixtures/heartbeats.json';
import otlp from '../spec/fixtures/otlp.json';
import replay from '../spec/fixtures/replay.json';
import all from '../spec/fixtures/scenarios.json';

export type Props = Record<string, unknown>;
export interface Step {
  do: string;
  args?: unknown[];
  steps?: Step[];
  branches?: Step[][];
  returns?: unknown;
  throws?: string;
  await?: boolean;
  client?: string;
}
export interface Scenario {
  name: string;
  capability: string;
  options?: Props;
  clients?: Record<string, Props>;
  respond?: Array<{ endpoint?: string; status: number; body?: unknown; headers?: Record<string, string> }>;
  config?: Props;
  configStatus?: number;
  steps: Step[];
  expect?: Props;
}

export const scenarios = (capabilities: string[]): Scenario[] =>
  [all, consent, config, replay, otlp, heartbeats].flatMap((f) => (f.scenarios as unknown as Scenario[]).filter((s) => capabilities.includes(s.capability)));

export interface Wire {
  endpoint: string;
  kind: 'item' | 'identify' | 'replay' | 'checkIn';
  value: Props;
}
export interface Recorded {
  path: string;
  query: URLSearchParams;
  headers: Headers;
  json?: Props;
  text: string;
}

const flat = (attrs: unknown): Props =>
  Object.fromEntries(
    ((attrs as { key: string; value: Props }[]) ?? []).map(({ key, value }) => {
      const v = Object.values(value ?? {})[0];
      return [key, 'intValue' in (value ?? {}) ? Number(v) : v];
    }),
  );

async function bytes(body: unknown): Promise<Uint8Array> {
  if (body == null) return new Uint8Array();
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (typeof (body as Blob).arrayBuffer === 'function') return new Uint8Array(await (body as Blob).arrayBuffer());
  return new TextEncoder().encode(String(body));
}

/** An in-process ingest: answers scripted responses in order, then 202, and keeps every request. */
export class Ingest {
  requests: Recorded[] = [];
  wire: Wire[] = [];
  reports: Props[] = [];
  hostRequests: { url: string; headers: Headers }[] = [];
  constructor(
    private respond: NonNullable<Scenario['respond']> = [],
    private config: { body?: Props; status?: number; lib?: string } = {},
  ) {
    this.respond = respond.slice();
    const min = config.body?.['min_sdk_version'] as Props | undefined;
    if (min && '$lib' in min) this.config.body = { ...config.body, min_sdk_version: { [config.lib ?? '']: min['$lib'] } };
  }

  transport = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const headers = new Headers(init.headers);
    // As the spec's mock ingest: the key in Authorization, or a publishable one in ?_k= for a beacon; never X-Tasalio-Key.
    const beacon = url.searchParams.get('_k')?.startsWith('tsl_pk_');
    if (headers.has('x-tasalio-key') || (!/^Bearer \S+$/.test(headers.get('authorization') ?? '') && !beacon && !url.pathname.startsWith('/v1/check-ins/'))) return Response.json({ error: 'missing_api_key' }, { status: 401 });
    if (url.pathname === '/v1/config') return Response.json(this.config.body ?? {}, { status: this.config.status ?? 200 });
    let raw = await bytes(init.body);
    if (headers.get('content-encoding') === 'gzip' || url.searchParams.get('compression') === 'gzip') raw = await bytes(await new Response(new Blob([raw as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'))).blob());
    const rec: Recorded = { path: url.pathname, query: url.searchParams, headers, text: '' };
    if (url.pathname === '/v1/replay') {
      const nl = raw.indexOf(10);
      const meta = JSON.parse(new TextDecoder().decode(raw.subarray(0, nl)));
      rec.json = meta;
      this.wire.push({ endpoint: '/v1/replay', kind: 'replay', value: { ...meta, segment: meta.seq, bytes: raw.length } });
    } else if (url.pathname.startsWith('/v1/check-ins/')) {
      const [token, signal = ''] = url.pathname.slice(14).split('/');
      rec.text = new TextDecoder().decode(raw);
      this.wire.push({ endpoint: '/v1/check-ins', kind: 'checkIn', value: { token, signal, rid: url.searchParams.get('rid') ?? undefined, body: rec.text } });
    } else {
      rec.text = new TextDecoder().decode(raw);
      rec.json = JSON.parse(rec.text);
      this.parse(rec);
    }
    this.requests.push(rec);
    const i = this.respond.findIndex((r) => !r.endpoint || r.endpoint === url.pathname);
    const r = i >= 0 ? this.respond.splice(i, 1)[0]! : { status: 202, body: { received: 1, rejected: 0, errors: [] } };
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: r.headers });
  };

  private parse(rec: Recorded): void {
    const j = rec.json!;
    const push = (kind: Wire['kind'], list: unknown) => {
      for (const value of (list as Props[]) ?? []) this.wire.push({ endpoint: rec.path, kind, value });
    };
    if (rec.path === '/v1/batch') {
      push('item', j['batch']);
      push('identify', j['identify']);
      const report = (j['client_report'] as Props | undefined)?.['discarded'];
      if (Array.isArray(report)) this.reports.push(...report);
    } else if (rec.path === '/v1/errors') push('item', j['errors']);
    else if (rec.path === '/v1/logs' || rec.path === '/v1/traces') {
      const [outer, inner, field] = rec.path === '/v1/logs' ? ['resourceLogs', 'scopeLogs', 'logRecords'] : ['resourceSpans', 'scopeSpans', 'spans'];
      for (const rl of (j[outer] as Props[]) ?? []) {
        const resource = flat((rl['resource'] as Props)?.['attributes']);
        for (const sl of (rl[inner] as Props[]) ?? [])
          for (const r of (sl[field] as Props[]) ?? []) {
            const body = r['body'] as Props | undefined;
            this.wire.push({ endpoint: rec.path, kind: 'item', value: { ...r, body: body && Object.values(body)[0], attributes: flat(r['attributes']), resource } });
          }
      }
    }
  }

  /** Requests that carried at least one record, per endpoint. */
  count(endpoint: string): number {
    return this.requests.filter((r) => {
      if (r.path !== endpoint && !(endpoint === '/v1/check-ins' && r.path.startsWith(endpoint))) return false;
      const j = r.json;
      if (r.path === '/v1/batch') return ((j?.['batch'] as unknown[])?.length ?? 0) + ((j?.['identify'] as unknown[])?.length ?? 0) > 0;
      return true;
    }).length;
  }
}

const empty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length) || (typeof v === 'object' && v !== null && !Array.isArray(v) && !Object.keys(v).length);

export function matches(want: unknown, have: unknown, memory: Map<string, unknown>): boolean {
  if (want === null) return empty(have);
  if (want === 'any') return !empty(have);
  if (Array.isArray(want)) return Array.isArray(have) && want.every((w, i) => matches(w, have[i], memory));
  if (typeof want === 'object') {
    const w = want as Props;
    if ('contains' in w) return typeof have === 'string' && have.includes(String(w['contains']));
    if ('pattern' in w) return typeof have === 'string' && new RegExp(String(w['pattern'])).test(have);
    if ('equals' in w) return have === memory.get(String(w['equals']));
    if (typeof have !== 'object' || have === null) return false;
    return Object.entries(w).every(([k, v]) => matches(v, (have as Props)[k], memory));
  }
  return want === have;
}

/** Asserts a scenario's `expect` against what the ingest received. */
export function check(ex: Props, ingest: Ingest, extra: { logged: string[]; storage?: () => { empty: boolean; cookies: Record<string, string>; local: Record<string, string>; session: Record<string, string> } }): void {
  const memory = new Map<string, unknown>();
  const find = (entry: Props) =>
    ingest.wire.find((w) => {
      if (entry['endpoint'] && w.endpoint !== entry['endpoint']) return false;
      const kind = (['item', 'identify', 'replay', 'checkIn'] as const).find((k) => k in entry);
      if (!kind || w.kind !== kind || !matches(entry[kind], w.value, memory)) return false;
      for (const [f, label] of Object.entries((entry['same'] as Record<string, string>) ?? {})) if (w.value[f] !== memory.get(label)) return false;
      for (const [f, label] of Object.entries((entry['differs'] as Record<string, string>) ?? {})) if (empty(w.value[f]) || w.value[f] === memory.get(label)) return false;
      const keys = entry['maxTopLevelKeys'] as { of: string[]; max: number } | undefined;
      if (keys && new Set(keys.of.flatMap((f) => Object.keys((w.value[f] as Props) ?? {}))).size > keys.max) return false;
      return true;
    });
  for (const entry of (ex['sent'] as Props[]) ?? []) {
    const w = find(entry);
    expect(w, `sent ${JSON.stringify(entry)}\nwire: ${JSON.stringify(ingest.wire.map((x) => x.value)).slice(0, 3000)}`).toBeTruthy();
    for (const [f, label] of Object.entries((entry['capture'] as Record<string, string>) ?? {})) memory.set(label, w!.value[f]);
  }
  for (const entry of (ex['notSent'] as Props[]) ?? []) expect(find(entry), `notSent ${JSON.stringify(entry)}`).toBeFalsy();
  for (const [endpoint, n] of Object.entries((ex['requests'] as Record<string, number>) ?? {})) expect(ingest.count(endpoint), `requests ${endpoint}`).toBe(n);
  for (const [message, n] of Object.entries((ex['errorCount'] as Record<string, number>) ?? {})) {
    const got = ingest.wire.filter((w) => w.endpoint === '/v1/errors' && ((w.value['exceptions'] as Props[])?.[0]?.['value'] === message)).length;
    expect(got, `errorCount ${message}`).toBe(n);
  }
  for (const r of (ex['report'] as Props[]) ?? []) {
    const sum = ingest.reports.filter((x) => x['reason'] === r['reason'] && x['category'] === r['category']).reduce((s, x) => s + Number(x['quantity']), 0);
    expect(sum, `report ${JSON.stringify(r)} in ${JSON.stringify(ingest.reports)}`).toBe(r['quantity']);
  }
  if (ex['spanCount'] !== undefined) expect(ingest.wire.filter((w) => w.endpoint === '/v1/traces').length).toBe(ex['spanCount']);
  const logged = ex['logged'];
  if (Array.isArray(logged)) for (const level of logged) expect(extra.logged, `logged ${level}`).toContain(level);
  else if (logged) expect(extra.logged.filter((l) => l === (logged as Props)['level']).length).toBe((logged as Props)['count']);
  for (const h of (ex['hostRequests'] as Props[]) ?? []) {
    const got = ingest.hostRequests.find((r) => r.url === h['url']);
    expect(got, `hostRequest ${h['url']}`).toBeTruthy();
    for (const [k, v] of Object.entries((h['headers'] as Props) ?? {})) expect(matches(v, got!.headers.get(k), memory), `header ${k} on ${h['url']}: ${got!.headers.get(k)}`).toBe(true);
  }
  if (ex['storage'] === 'empty') expect(extra.storage!(), 'storage empty').toEqual({ empty: true, cookies: {}, local: {}, session: {} });
  if (Array.isArray(ex['storage'])) {
    const s = extra.storage!();
    const keys = [...Object.keys(s.cookies), ...Object.keys(s.local), ...Object.keys(s.session)];
    expect(keys.filter((k) => !(ex['storage'] as string[]).includes(k)), 'storage holds only the listed keys').toEqual([]);
  }
  for (const [name, v] of Object.entries((ex['cookies'] as Props) ?? {})) expect(matches(v, extra.storage!().cookies[name], memory), `cookie ${name}`).toBe(true);
}

/** `error(m)`, `bigint(n)` and `props(n)` in fixture args. */
export function value(v: unknown): unknown {
  if (typeof v === 'string') {
    const m = /^(error|bigint|props)\((.*)\)$/s.exec(v);
    if (m?.[1] === 'error') return new Error(m[2]);
    if (m?.[1] === 'bigint') return BigInt(m[2]!);
    if (m?.[1] === 'props') return Object.fromEntries(Array.from({ length: Number(m[2]) }, (_, i) => [`p${i}`, `v${i}`]));
    return v;
  }
  if (Array.isArray(v)) return v.map(value);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, value(x)]));
  return v;
}

/** The options as the fixtures spell them, in this SDK's names. */
export function options(o: Props = {}): Props {
  const out: Props = { ...o };
  if (out['hooks'] === 'poisonProperty') {
    delete out['hooks'];
    out['beforeTrack'] = (e: Props) => (e['name'] === 'poison' ? { ...e, poison: BigInt(1) } : e);
  }
  return out;
}

export type Call = (step: Step, run: (steps: Step[]) => Promise<unknown>) => unknown;

/** Runs steps in order; nested `steps` become the callback of the step that holds them. */
export async function run(steps: Step[], call: Call, state: { closing?: Promise<unknown> } = {}): Promise<unknown> {
  let result: unknown;
  for (const step of steps) {
    if (step.do === 'value') return step.args?.[0];
    if (step.do === 'throw') throw new Error(String(step.args?.[0]));
    if (step.do === 'yield') {
      await new Promise((r) => setTimeout(r, 0));
      continue;
    }
    if (step.do === 'awaitClose') {
      result = await state.closing;
      if ('returns' in step) expect(result).toEqual(step.returns);
      continue;
    }
    if (step.do === 'parallel') {
      await Promise.all((step.branches ?? []).map((b) => run(Array.isArray(b) ? b : (b as { steps: Step[] }).steps, call, state)));
      continue;
    }
    if (step.do === 'repeat') {
      for (let i = 0; i < Number(step.args?.[0]); i++) await run(step.steps ?? [], call, state);
      continue;
    }
    let out: unknown;
    let threw: unknown;
    try {
      out = call({ ...step, args: value(step.args ?? []) as unknown[] }, (s) => run(s, call, state));
      if (step.do === 'close' && step.await === false) {
        state.closing = out as Promise<unknown>;
        continue;
      }
      out = await out;
    } catch (e) {
      threw = e;
    }
    if (step.throws !== undefined) expect((threw as Error | undefined)?.message, `${step.do} throws`).toBe(step.throws);
    else if (threw) throw threw;
    if ('returns' in step) expect(out, `${step.do} returns`).toEqual(step.returns);
  }
  return result;
}
