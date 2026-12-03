import { expect, it } from 'vitest';

it('the stub queues calls that run once the script arrives', async () => {
  const sent: string[] = [];
  const transport = async (url: string, init: RequestInit) => (sent.push(`${url} ${init.body}`), new Response('{}', { status: 202 }));
  const w = window as unknown as { Tasalio: Record<string, (...a: unknown[]) => void> & { q: unknown[][] } };
  w.Tasalio = { q: [] } as never;
  for (const m of ['init', 'track']) w.Tasalio[m] = (...a: unknown[]) => void w.Tasalio.q.push([m, ...a]);
  w.Tasalio['init']!({ key: 'tsl_pk_test', host: 'https://ingest.test', transport, filterBots: false, defaultIntegrations: false });
  w.Tasalio['track']!('queued');
  await import('../packages/browser/src/global');
  await (w.Tasalio as unknown as { flush(): Promise<boolean> }).flush();
  expect(sent.some((s) => s.includes('/v1/batch') && s.includes('"queued"'))).toBe(true);
});
