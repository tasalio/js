import { record as rrweb } from '@rrweb/record';
import { gzip } from '@tasalio/core/http';
import { bytes as size, fnv, isObj, str, timer as later, uuid, type Props } from '@tasalio/core/util';
import type { BrowserClient } from './client';
import type { ReplaySettings } from './replay';
import { VERSION } from './version';

type Mode = 'buffer' | 'session';
type Event = { type: number; timestamp: number; data?: Props };

const STATE = 'tsl_replay';
const PARKED = 'tsl_replay_buffer';
const strip = (href: string) => href.split(/[?#]/)[0]!.slice(0, 2048);
const at = (line: string) => Number(/"timestamp":(\d+)/.exec(line)?.[1] ?? Date.now());
// Every input type rrweb can mask, `hidden` (often a CSRF token) and `file` (a local path) included.
const INPUTS = Object.fromEntries(
  'color date datetime-local email month number range search tel text time url week textarea select password hidden file'.split(' ').map((t) => [t, true]),
);
// Attributes that carry what a page says: masked wherever its text is. A link keeps its origin, never its path.
const WORDS = /^(?:aria-label|aria-description|title|alt|placeholder|value|data-.+)$/;
const LINKS = /^(?:href|src|srcset|action)$/;
const veil = (tag: string, name: string, value: string) => {
  if (!LINKS.test(name)) return value.replace(/\S/g, '*');
  if (tag === 'link') return value;
  try {
    const u = new URL(value, location.href);
    return /^https?:$/.test(u.protocol) ? `${u.origin}/*` : '*';
  } catch {
    return '*';
  }
};
const ss = {
  get: (k: string) => {
    try {
      return JSON.parse(sessionStorage.getItem(k) ?? 'null') as Props | null;
    } catch {
      return null;
    }
  },
  set: (k: string, v: unknown) => {
    try {
      if (v === undefined) sessionStorage.removeItem(k);
      else sessionStorage.setItem(k, JSON.stringify(v));
    } catch {
      // a full or missing sessionStorage costs the buffer across loads, nothing else
    }
  },
};

// rrweb runs the page's calls to these inside its error handler, with its own code. Wrapped first, what the
// natives throw is known to be the page's and goes back to it. The wrappers stay for the page's life.
const thrown = new WeakSet<object>();
let marked = false;
const markNatives = () => {
  if (marked) return;
  marked = true;
  const W = window as unknown as Record<string, { prototype: Record<string, unknown> } | undefined>;
  for (const [type, names] of [['CSSStyleSheet', 'insertRule deleteRule replace replaceSync'], ['CSSGroupingRule', 'insertRule deleteRule'], ['CSSStyleDeclaration', 'setProperty removeProperty']] as const) {
    const proto = W[type]?.prototype;
    for (const name of names.split(' ')) {
      const native = proto?.[name];
      if (typeof native !== 'function') continue;
      try {
        proto![name] = function (this: unknown) {
          try {
            // eslint-disable-next-line prefer-rest-params
            return native.apply(this, arguments);
          } catch (error) {
            if (typeof error === 'object' && error) thrown.add(error);
            throw error;
          }
        };
      } catch {
        // a frozen prototype: rrweb cannot patch it either
      }
    }
  }
};

/** Records with rrweb and sends a segment every 5 seconds or at 1 MiB (api.md section 19). Returns the stop. */
export function record(c: BrowserClient, o: ReplaySettings, sampled: boolean, ended: () => void): () => void {
  let who = c.actor();
  const session = who.session_id!;
  const saved = ss.get(STATE);
  // A duplicated tab copies sessionStorage; only the tab that wrote the state resumes it.
  const resumed = saved?.['s'] === session && saved['tab'] === c.tab;
  let mode: Mode | null = resumed ? (saved['m'] as Mode) : sampled ? 'session' : 'buffer';
  let id = resumed ? String(saved['id']) : uuid();
  let seq = resumed ? Number(saved['seq']) : 0;
  let started = resumed ? Number(saved['t']) : Date.now();
  let slow = resumed && saved['slow'] === true;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const errorAllowed = sampled || fnv(`${session}:replay-error`) < o.errorRate;
  let lines: string[] = [];
  let bytes = 0;
  let unsent = 0;
  let n = { clicks: 0, keypresses: 0, errors: 0, rage_clicks: 0, dead_clicks: 0, active_ms: 0 };
  let urls: string[] = [];
  let lastInput = 0;
  let lastActive = 0;
  let paused = false;
  let excluded = false;
  let stopRecording: (() => void) | undefined;
  let sending = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | undefined;
  const offs: Array<() => void> = [];

  const save = () => ss.set(STATE, mode && { s: session, tab: c.tab, id, seq, t: started, m: mode, slow });
  const url = (href: string) => {
    const u = strip(href);
    if (urls[urls.length - 1] !== u && urls.length < 25) urls.push(u);
  };
  const clear = () => {
    lines = [];
    bytes = 0;
    urls = [];
    n = { clicks: 0, keypresses: 0, errors: 0, rage_clicks: 0, dead_clicks: 0, active_ms: 0 };
  };
  const custom = (tag: string, payload: Props) => {
    if (stopRecording && !paused && !excluded) c.guard('replay', () => rrweb.addCustomEvent(tag, payload));
  };
  const blocked = () => {
    const p = location.pathname.toLowerCase();
    return o.excluded.some((g) => g.test(p)) || (o.included.length > 0 && !o.included.some((g) => g.test(p)));
  };

  const emit = (e: Event, checkout?: boolean) => {
    try {
      take(e, checkout);
    } catch (error) {
      c.log.debug(`replay: an event was skipped: ${str(error)}`);
    }
  };
  const masked = (el: Element | null) => !el || ((o.maskAllText || !!el.closest(o.mask)) && !(o.unmask && el.closest(o.unmask)));
  const scrub = (id: unknown, attributes: unknown) => {
    const el = rrweb.mirror.getNode(id as number) as Element | null;
    if (!isObj(attributes) || !masked(el)) return;
    const tag = el?.tagName.toLowerCase() ?? '';
    for (const [name, value] of Object.entries(attributes)) {
      if (typeof value === 'string' && value && (WORDS.test(name) || LINKS.test(name))) attributes[name] = veil(tag, name, value);
    }
  };
  const walk = (node: Props) => {
    if (node['type'] === 2) scrub(node['id'], node['attributes']);
    for (const child of (node['childNodes'] as Props[] | undefined) ?? []) walk(child);
  };

  const take = (e: Event, checkout?: boolean) => {
    // A checkout that never delivers its full snapshot leaves rrweb stuck: start it again.
    if (e.type === 4) watchdog ??= later(() => ((watchdog = undefined), mode && (c.log.debug('replay: no full snapshot, restarting'), start())), 5000);
    if (e.type === 2) watchdog = void clearTimeout(watchdog);
    if (!mode || excluded) return;
    if (mode === 'buffer' && checkout && e.type === 4) clear();
    const source = e.type === 3 ? e.data?.['source'] : undefined;
    if (source === 2 || source === 3 || source === 5 || source === 6) {
      if (paused) {
        paused = false;
        lastInput = e.timestamp;
        rrweb.takeFullSnapshot(true);
        return;
      }
      n.active_ms += Math.min(5000, Math.max(0, e.timestamp - Math.max(lastActive, e.timestamp - 5000)));
      lastActive = e.timestamp;
      lastInput = e.timestamp;
      if (source === 2 && e.data?.['type'] === 2) n.clicks++;
      if (source === 5) n.keypresses++;
    } else if (mode === 'session' && lastInput && e.timestamp - lastInput > 300_000) paused = true;
    if (paused) return;
    if (source === 0) {
      const d = e.data!;
      const count = ['adds', 'removes', 'texts', 'attributes'].reduce((s, k) => s + ((d[k] as unknown[] | undefined)?.length ?? 0), 0);
      if (count > 10_000) return stop('more than 10,000 DOM changes at once');
    }
    if (e.type === 4 && typeof e.data?.['href'] === 'string') url((e.data['href'] = strip(e.data['href'])));
    lastInput ||= e.timestamp;
    if (e.type === 2) walk(e.data!['node'] as Props);
    if (source === 0) {
      for (const a of (e.data!['adds'] as Props[] | undefined) ?? []) walk(a['node'] as Props);
      for (const a of (e.data!['attributes'] as Props[] | undefined) ?? []) scrub(a['id'], a['attributes']);
    }
    const line = JSON.stringify(e);
    const weight = size(line);
    lines.push(line);
    bytes += weight;
    unsent += weight;
    if (mode === 'buffer' && bytes > 20 << 20) clear();
    if (unsent > 20 << 20) return stop('more than 20 MiB not yet sent');
    if (mode === 'session' && bytes >= 1 << 20) void flush();
  };

  const flush = (force = false): Promise<void> => {
    if (mode !== 'session' || !lines.length) return sending;
    const ids = c.actor();
    if (!c.identified || !ids.session_id) {
      drop();
      return sending;
    }
    if (ids.session_id !== session) return end('the session ended');
    who = ids;
    return send(force);
  };

  /** A segment of what is buffered, under the ids last seen in this session. */
  const send = (force: boolean): Promise<void> => {
    const first = at(lines[0]!);
    const last = at(lines[lines.length - 1]!);
    if (seq === 0 && !force && Date.now() - started < o.minimumMs) return sending;
    const meta = {
      replay_id: id,
      seq,
      session_id: session,
      device_id: who.device_id,
      user_id: who.user_id,
      replay_started_at: started,
      started_at: first,
      ended_at: Math.max(first, last),
      release: c.o.release || undefined,
      environment: c.o.environment,
      urls,
      ...n,
      lib: 'tasalio-browser',
      lib_version: VERSION,
    };
    const text = lines.join('\n');
    const size = bytes;
    clear();
    seq++;
    save();
    sending = sending.then(async () => {
      const zipped = await gzip(text);
      if (!zipped) return void c.log.debug('replay: a segment could not be compressed and was dropped');
      await deliver(new Blob([JSON.stringify(meta), '\n', zipped], { type: 'text/plain' }), size);
    }).catch(() => undefined);
    return sending;
  };

  const deliver = async (body: Blob, weight: number): Promise<void> => {
    if (!c.identified) return;
    for (let tries = 0; tries < 3; tries++) {
      if (document.visibilityState === 'hidden' && c.beacon('/v1/replay', body)) break;
      const status = await c.fetch(`${c.o.host}/v1/replay`, { method: 'POST', body, headers: c.auth(), credentials: 'omit', redirect: 'manual' }).then((r) => r.status, () => 0);
      if (status === 403 || status === 409 || status === 429) return stop(`the server answered ${status}`);
      // Offline, a segment waits for the network; its bytes still count towards the 20 MiB that stops recording.
      if (status === 0 && !c.online()) {
        if (held.push([body, weight]) === 1) addEventListener('online', () => held.splice(0).forEach(([b, w]) => (sending = sending.then(() => deliver(b, w)).catch(() => undefined))), { once: true });
        return;
      }
      if (status !== 503 && status !== 0) break;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** tries));
    }
    unsent = Math.max(0, unsent - weight);
  };
  const held: Array<[Blob, number]> = [];

  /** The session is over (rotated, or reset): its tail goes under its own ids, and the next session may record. */
  const end = (why: string): Promise<void> => {
    const tail = mode === 'session' && lines.length ? send(false) : sending;
    ss.set(PARKED, undefined);
    stop(why);
    ss.set(STATE, undefined);
    ended();
    return tail;
  };

  const start = () => {
    halt();
    markNatives();
    const t0 = performance.now();
    stopRecording = c.guard('replay', () =>
      rrweb<Event>({
        emit,
        checkoutEveryNms: mode === 'buffer' ? 60_000 : 300_000,
        blockSelector: o.block || undefined,
        maskTextSelector: o.maskAllText ? '*' : o.mask || undefined,
        maskInputOptions: INPUTS,
        maskTextFn: (t, el) => (o.unmask && el?.closest(o.unmask) ? t : t.replace(/\S/g, '*')),
        maskInputFn: (t) => '*'.repeat(t.length),
        slimDOMOptions: 'all',
        inlineStylesheet: !slow,
        sampling: { mousemove: 50, scroll: 150, input: 'last' },
        // rrweb's own failures stay inside it; the page's own (a CSS rule its insertRule refuses) reach the page.
        errorHandler: (error) => !(typeof error === 'object' && error && thrown.has(error)),
      }),
    ) as (() => void) | undefined;
    if (!stopRecording) return stop('rrweb did not start');
    if (!slow && performance.now() - t0 > 500) {
      slow = true;
      save();
      c.log.debug('replay: the first snapshot took over 500 ms; stylesheets are no longer inlined for this session');
    }
    if (mode === 'session' && !timer) timer = setInterval(() => void flush(), 5000);
  };
  const halt = () => {
    c.guard('replay', () => stopRecording?.());
    stopRecording = undefined;
    clearInterval(timer);
    clearTimeout(watchdog);
    timer = watchdog = undefined;
  };
  const stop = (why: string) => {
    c.log.debug(`replay stopped: ${why}`);
    mode = null;
    if (c.replayId === id) c.replayId = undefined;
    halt();
    clear();
    offs.splice(0).forEach((f) => f());
  };
  const drop = () => {
    stop('no consent');
    ss.set(STATE, undefined);
    ss.set(PARKED, undefined);
  };
  const convert = () => {
    mode = 'session';
    started = lines.length ? at(lines[0]!) : Date.now();
    save();
    void flush(true);
    start();
  };

  if (mode === 'buffer') {
    const parked = ss.get(PARKED);
    ss.set(PARKED, undefined);
    if (parked?.['s'] === session && parked['tab'] === c.tab && parked['id'] === id && Array.isArray(parked['lines'])) {
      lines = parked['lines'] as string[];
      bytes = lines.reduce((s, l) => s + size(l), 0);
      if (isObj(parked['n'])) n = parked['n'] as typeof n;
      urls = Array.isArray(parked['u']) ? (parked['u'] as string[]) : [];
    }
  }
  c.replayId = id;
  excluded = blocked();
  save();
  start();
  if (!mode) return () => undefined;
  // A session buffering since an unsampled page records once a page samples it, keeping the buffered minute.
  if (mode === 'buffer' && sampled) convert();

  const onPark = () => {
    if (mode === 'buffer' && bytes && bytes < 1 << 20) ss.set(PARKED, { s: session, tab: c.tab, id, lines, n, u: urls });
  };
  addEventListener('pagehide', onPark);
  offs.push(
    () => removeEventListener('pagehide', onPark),
    c.on('hide', () => void flush()),
    c.on('flush', (also) => (also as Promise<void>[] | undefined)?.push(flush())),
    c.on('capture', (r) => {
      const rec = r as Props;
      if (rec['session_id'] && rec['session_id'] !== session) return void end('the session ended');
      if (!mode || ((rec['mechanism'] as Props)?.['synthetic'] && mode === 'buffer') || !errorAllowed) return;
      rec['replay_id'] = id;
      n.errors++;
      const ex = (rec['exceptions'] as Props[])[0];
      custom('tsl.error', { event_id: rec['event_id'], type: ex?.['type'], message: ex?.['value'] });
      if (mode === 'buffer') convert();
    }),
    c.on('event', (r) => {
      if ((r as Props)['session_id'] && (r as Props)['session_id'] !== session) return void end('the session ended');
      const name = String((r as Props)['name']);
      if (name === '$rageclick' || name === '$deadclick') {
        n[name === '$rageclick' ? 'rage_clicks' : 'dead_clicks']++;
        custom(name === '$rageclick' ? 'tsl.rage_click' : 'tsl.dead_click', { selector: ((r as Props)['payload'] as Props)?.['$selector'] });
      }
      if (name === '$pageview') {
        const was = excluded;
        excluded = blocked();
        if (!excluded) url(location.href);
        if (was && !excluded && stopRecording) rrweb.takeFullSnapshot(true);
      }
      if (mode === 'buffer' && o.triggers.includes(name)) {
        custom('tsl.trigger', { event: name });
        convert();
      }
    }),
    c.on('breadcrumb', (b) => {
      const cat = String((b as Props)['category']);
      if ((cat === 'console' && !o.console) || (cat === 'fetch' && !o.network)) return;
      custom('tsl.crumb', b as Props);
    }),
    c.on('reset', () => void end('reset')),
  );
  return () => {
    void flush();
    stop('closed');
  };
}
