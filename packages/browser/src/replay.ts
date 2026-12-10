import type { Integration } from '@tasalio/core/options';
import { fnv, isObj, type Props } from '@tasalio/core/util';
import type { BrowserClient } from './client';

export interface ReplayOptions {
  /** Share of sessions recorded from the first page view. Default: the project's setting, else 1. */
  sampleRate?: number;
  /** Share of the rest that keep the last minute and send it when an error is captured. Default 1. */
  onErrorSampleRate?: number;
  /** A recording shorter than this sends nothing. Default 5000. */
  minimumDurationMs?: number;
  /** Mask every text node, not only inputs. Default: the project's setting, else `false`. */
  maskAllText?: boolean;
  /** Elements recorded as empty boxes, added to `.tsl-block`. */
  blockSelector?: string;
  /** Elements whose text is masked, added to `.tsl-mask`. */
  maskSelector?: string;
}

export interface ReplaySettings {
  minimumMs: number;
  maskAllText: boolean;
  block: string;
  mask: string;
  unmask: string;
  excluded: RegExp[];
  included: RegExp[];
  triggers: string[];
  console: boolean;
  network: boolean;
  errorRate: number;
}

const rate = (...v: unknown[]) => {
  const n = v.find((x) => typeof x === 'number' && x >= 0 && x <= 1);
  return n === undefined ? 1 : (n as number);
};
const list = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s !== '').slice(0, 30) : []);
const glob = (p: string) => new RegExp(`^${p.toLowerCase().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
/** The selectors the browser takes, as one, and those it refuses. */
const selectors = (...parts: unknown[]): { ok: string; bad: string[] } => {
  const bad: string[] = [];
  const ok = parts
    .flatMap((p) => (Array.isArray(p) ? list(p) : typeof p === 'string' && p ? [p] : []))
    .filter((s) => {
      try {
        document.querySelector(s);
        return true;
      } catch {
        bad.push(s);
        return false;
      }
    });
  return { ok: ok.join(','), bad };
};

const PAGE = globalThis as { __tasalio_recording__?: boolean };
/** The session in which this tab was last clicked or typed in. */
const ACTIVE = 'tsl_replay_active';
/** A click or key press, from the page's start: the browser keeps that whether or not the recorder had loaded. */
const activated = () => navigator.userActivation?.hasBeenActive === true;

/**
 * Session replay (spec section 12). The recorder, with rrweb, loads only once a session will be recorded.
 * Options passed here win over the project's settings from `/v1/config`.
 */
export const replay = (options: ReplayOptions = {}): Integration => ({
  name: 'replay',
  setup: ((c: BrowserClient) => {
    let stop: (() => void) | undefined;
    let ended = false;
    const release = () => {
      PAGE.__tasalio_recording__ = false;
      stop = undefined;
    };
    const begin = async () => {
      await c.ready;
      const r: Props = isObj(c.remote['replay']) ? c.remote['replay'] : {};
      const services = isObj(c.remote['services']) ? c.remote['services'] : {};
      // A prerendered page is recorded once someone sees it.
      if ((document as { prerendering?: boolean }).prerendering) await new Promise((r) => document.addEventListener('prerenderingchange', r, { once: true }));
      const session = c.actor().session_id;
      if (ended || stop || !c.d || !session || r['enabled'] === false || services['replay'] === false || typeof CompressionStream !== 'function') return;
      const block = selectors('.tsl-block', options.blockSelector, r['block_selectors']);
      const mask = selectors('.tsl-mask', options.maskSelector, r['mask_selectors']);
      const unmask = selectors('.tsl-unmask', r['unmask_selectors']);
      // A mask that does not apply would leak what it was meant to hide; an unmask that does not apply hides a little more.
      for (const s of [block, mask]) if (s.bad.length) return c.log.warn(`replay is off: the selector "${s.bad[0]}" is not valid CSS here, so masking could not be kept`);
      if (unmask.bad.length) c.log.warn(`replay: the unmask selector "${unmask.bad[0]}" is not valid CSS here and was skipped`);
      const settings: ReplaySettings = {
        minimumMs: typeof options.minimumDurationMs === 'number' ? options.minimumDurationMs : typeof r['minimum_duration_ms'] === 'number' ? r['minimum_duration_ms'] : 5000,
        maskAllText: options.maskAllText ?? r['mask_all_text'] === true,
        block: block.ok,
        mask: mask.ok,
        unmask: unmask.ok,
        excluded: list(r['excluded_pages']).map(glob),
        included: list(r['included_pages']).map(glob),
        triggers: list(r['trigger_events']),
        console: r['record_console'] !== false,
        network: r['record_network'] !== false,
        errorRate: rate(options.onErrorSampleRate, r['on_error_sample_rate']),
      };
      const sampled = fnv(`${session}:replay`) < rate(options.sampleRate, r['sample_rate']);
      const buffered = fnv(`${session}:replay-error`) < settings.errorRate || settings.triggers.length > 0;
      if (!sampled && !buffered && !sessionStorage.getItem('tsl_replay')) return;
      const { record } = await import('./recorder');
      if (ended || stop) return;
      // Someone who clicked before the recorder loaded, here or on a page of the session it never reached, is there (spec section 12).
      const present = activated() || sessionStorage.getItem(ACTIVE) === session;
      // Two recorders patch the same browser APIs and each records the other's work (spec section 12).
      if (PAGE.__tasalio_recording__) return c.log.warn('replay is off: another session recorder is already running on this page');
      PAGE.__tasalio_recording__ = true;
      // Once the session rotates or resets, the next one is sampled afresh.
      const end = c.guard('replay', () => record(c, settings, sampled, present, () => (release(), start())));
      if (end) stop = () => (end(), release());
      else release();
    };
    const start = () => void begin().catch((e) => c.log.debug(`replay did not start: ${String(e)}`));
    const offs = [
      c.on('consent', (v) => {
        if (v === 'granted') return start();
        stop?.();
      }),
      c.on('hide', () => {
        const session = c.actor().session_id;
        if (session && activated()) sessionStorage.setItem(ACTIVE, session);
      }),
    ];
    start();
    return () => {
      ended = true;
      offs.forEach((off) => off());
      stop?.();
    };
  }) as Integration['setup'],
});
