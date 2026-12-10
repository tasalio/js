import type { NodeOptions } from '@tasalio/node';
import { OTLPHttpJsonTraceExporter, registerOTel } from '@vercel/otel';
import { tasalioExporter } from './index';

export { onRequestError, tasalioExporter } from './index';

type Ids = { user?: string; device?: string; session?: string };

const identity = (scope: () => Ids | undefined) => ({
  onStart(span: { setAttributes(a: Record<string, string>): unknown }) {
    const s = scope();
    if (!s) return;
    const a: Record<string, string> = {};
    if (s.user) a['user.id'] = s.user;
    if (s.device) a['device.id'] = a['tasalio.device_id'] = s.device;
    if (s.session) a['session.id'] = s.session;
    span.setAttributes(a);
  },
  onEnd() {},
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
});

/**
 * `export { register, onRequestError } from '@tasalio/nextjs/otel'` with `@vercel/otel` installed: Next's
 * own spans go to Tasalio with the visitor's ids, and Tasalio's tracer stays off so no span is sent twice.
 */
export async function register(options: NodeOptions = {}): Promise<void> {
  const runtime = process.env['NEXT_RUNTIME'];
  if (runtime !== 'nodejs' && runtime !== 'edge') return;
  const sdk = runtime === 'edge' ? await import('@tasalio/node/edge') : await import('@tasalio/node');
  const c = sdk.init({ ...options, traces: false });
  if (!c.d) return;
  registerOTel({
    serviceName: c.o.service || undefined,
    traceExporter: c.redactExporter(new OTLPHttpJsonTraceExporter(tasalioExporter({ key: c.o.key, host: c.o.host }))),
    spanProcessors: ['auto', identity(() => sdk.getClient()?.scope()) as never],
  });
}
