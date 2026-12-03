import * as api from './index';

/**
 * `window.Tasalio` for the script tag. `<script src=".../tasalio.min.js" data-key="tsl_pk_...">` starts
 * itself from its `data-*` attributes; the install guide's stub queues calls in `Tasalio.q` until then.
 */
const w = window as { Tasalio?: { q?: unknown[][] } };
// The stub queues calls made before this file loads; a page stuck in a loop before then costs at most 500.
const queued = Array.isArray(w.Tasalio?.q) ? w.Tasalio.q.slice(0, 500) : [];
w.Tasalio = api as never;
const script = (document.currentScript ?? document.querySelector('script[data-key]')) as HTMLScriptElement | null;
if (script?.dataset['key'] && !queued.some((call) => call[0] === 'init')) {
  const options: Record<string, unknown> = {};
  for (const [k, v = ''] of Object.entries(script.dataset)) {
    options[k] = v === '' || v === 'true' ? true : v === 'false' ? false : v !== '' && !Number.isNaN(Number(v)) && k !== 'key' && k !== 'release' ? Number(v) : v;
  }
  delete options['replay'];
  api.init(options);
  if (script.hasAttribute('data-replay')) {
    const tag = document.createElement('script');
    tag.src = script.src.replace(/[^/?#]*([?#].*)?$/, 'tasalio-replay.min.js');
    tag.nonce = script.nonce;
    document.head.append(tag);
  }
}
for (const [method, ...args] of queued) {
  try {
    (api as unknown as Record<string, (...a: unknown[]) => void>)[String(method)]?.(...args);
  } catch {
    // one bad queued call does not stop the rest
  }
}
