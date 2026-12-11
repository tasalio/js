import { getClient, init, VERSION, type NodeOptions } from '@tasalio/node';

type Attributes = Record<string, string>;
interface Span {
  setAttributes(a: Attributes): unknown;
}

/** Adds the visitor's device, session and user from the Tasalio scope to every span as it starts. */
export const identityProcessor = {
  onStart(span: Span) {
    const s = getClient()?.scope();
    if (!s) return;
    const a: Attributes = {};
    if (s.device) a['device.id'] = a['tasalio.device_id'] = s.device;
    if (s.session) a['session.id'] = s.session;
    if (s.user) a['user.id'] = s.user;
    span.setAttributes(a);
  },
  onEnd() {},
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
};

/** Where OpenTelemetry's exporters send, with the secret key. */
export function exporterConfig(options: { key?: string; host?: string } = {}) {
  const key = options.key ?? process.env['TASALIO_KEY'] ?? '';
  const host = (options.host ?? process.env['TASALIO_HOST'] ?? 'https://in.tasalio.com').replace(/\/+$/, '');
  const userAgent = `tasalio-node/${VERSION}`;
  return { traces: { url: `${host}/v1/traces`, headers: { Authorization: `Bearer ${key}` }, userAgent }, logs: { url: `${host}/v1/logs`, headers: { Authorization: `Bearer ${key}` }, userAgent } };
}

/**
 * One call for OpenTelemetry: starts Tasalio, then the OpenTelemetry Node SDK with the default
 * instrumentations (http, fetch, pg, mysql2, mongodb, redis, Prisma, pino, GraphQL and more) exporting
 * to Tasalio. Errors, events and logs then carry OpenTelemetry's trace and span ids, and OpenTelemetry alone makes the
 * SERVER and CLIENT spans. Needs `@opentelemetry/api`, `@opentelemetry/sdk-node`, `@opentelemetry/exporter-trace-otlp-http`,
 * `@opentelemetry/exporter-logs-otlp-http` and `@opentelemetry/auto-instrumentations-node`.
 */
export async function register(options: NodeOptions & { instrumentations?: unknown[] } = {}): Promise<{ shutdown(): Promise<void> }> {
  const { instrumentations, ...rest } = options;
  const c = getClient() ?? init({ ...rest, traces: false });
  const [api, { NodeSDK }, { OTLPTraceExporter }, { OTLPLogExporter }, logs, auto] = await Promise.all([
    import('@opentelemetry/api'),
    import('@opentelemetry/sdk-node'),
    import('@opentelemetry/exporter-trace-otlp-http'),
    import('@opentelemetry/exporter-logs-otlp-http'),
    import('@opentelemetry/sdk-logs'),
    instrumentations ? undefined : import('@opentelemetry/auto-instrumentations-node'),
  ]);
  const config = exporterConfig({ key: c.o.key, host: c.o.host });
  const { BatchSpanProcessor } = await import('@opentelemetry/sdk-trace');
  const sdk = new NodeSDK({
    serviceName: c.o.service || undefined,
    spanProcessors: [identityProcessor as never, new BatchSpanProcessor({ exporter: c.redactExporter(new OTLPTraceExporter(config.traces)) })],
    logRecordProcessors: [new logs.BatchLogRecordProcessor({ exporter: c.redactExporter(new OTLPLogExporter(config.logs)) })],
    instrumentations: (instrumentations ?? [auto!.getNodeAutoInstrumentations({ '@opentelemetry/instrumentation-fs': { enabled: false } })]) as never,
  });
  sdk.start();
  c.otel = () => {
    const s = api.trace.getSpanContext(api.context.active());
    return s && api.isSpanContextValid(s) ? { t: s.traceId, s: s.spanId, sampled: (s.traceFlags & api.TraceFlags.SAMPLED) !== 0 } : undefined;
  };
  return sdk;
}
