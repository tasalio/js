import { afterEach, beforeEach, expect, it } from 'vitest';
import * as sdk from '../packages/browser/src/index';
import { consoleLogs } from '../packages/browser/src/console-logs';
import { Ingest, type Props } from './runner';

const wipe = () => {
  localStorage.clear();
  sessionStorage.clear();
  delete (globalThis as { __tasalio__?: unknown }).__tasalio__;
};
const start = async (config: Props, extra: Props = {}) => {
  const ingest = new Ingest([], { body: config });
  const c = sdk.createClient({ key: 'tsl_pk_test', host: 'https://ingest.test', transport: ingest.transport, filterBots: false, integrations: [sdk.breadcrumbs(), consoleLogs()], ...extra } as sdk.BrowserOptions);
  await c.ready;
  return { c, ingest };
};
const lines = (ingest: Ingest) => ingest.wire.filter((w) => w.endpoint === '/v1/console').map((w) => w.value);

beforeEach(wipe);
afterEach(async () => {
  await sdk.getClient()?.close(0);
  wipe();
});

it('console lines go to /v1/console once the project keeps them, with the session, redacted', async () => {
  const { ingest } = await start({ console_logs: true }, { release: 'shop@1.2.0' });
  console.warn('cart total is NaN', { password: 'hunter2hunter2' });
  console.info('[tasalio] the SDK’s own line');
  await sdk.flush();
  const sent = lines(ingest);
  expect(sent).toHaveLength(1);
  const line = sent[0]!;
  expect(line).toMatchObject({ severityNumber: 13, severityText: 'warning', resource: { 'telemetry.sdk.name': 'tasalio-browser', 'service.version': 'shop@1.2.0' } });
  expect(line['body']).toContain('cart total is NaN');
  expect(line['body']).not.toContain('hunter2hunter2');
  const attributes = line['attributes'] as Props;
  expect(attributes['session.id']).toMatch(/^[\da-f-]{36}$/);
  expect(attributes['device.id']).toMatch(/^[\da-f-]{36}$/);
  expect(ingest.requests.find((r) => r.path === '/v1/console')!.query.get('_k')).toBe('tsl_pk_test');
});

it('sends nothing while the project does not keep them, its logs are off, or the code says logs: false', async () => {
  for (const [config, extra] of [[{}, {}], [{ console_logs: true, services: { logs: false } }, {}], [{ console_logs: true }, { logs: false }]] as [Props, Props][]) {
    const { ingest } = await start(config, extra);
    console.error('boom');
    await sdk.flush();
    expect(lines(ingest), JSON.stringify([config, extra])).toEqual([]);
    await sdk.getClient()?.close(0);
    wipe();
  }
});

it('keeps at most 1,000 lines a page view', async () => {
  const { c, ingest } = await start({ console_logs: true }, { maxQueueSize: 5000 });
  for (let i = 0; i < 1001; i++) console.debug(`line ${i}`);
  c.emit('event', { name: '$pageview' });
  console.debug('next page');
  await sdk.flush();
  const sent = lines(ingest).map((l) => l['body']);
  expect(sent).toHaveLength(1001);
  expect(sent.at(-2)).toBe('line 999');
  expect(sent.at(-1)).toBe('next page');
});
