import { userEvent } from 'vitest/browser';
import { expect, it } from 'vitest';
import { createClient, flush, getClient } from '../packages/browser/src/index';
import { webVitals } from '../packages/browser/src/web-vitals';

it('sends LCP, FCP, TTFB, CLS and INP with what caused them', async () => {
  const events: Record<string, unknown>[] = [];
  const transport = async (_url: string, init: RequestInit) => {
    const body = init.body instanceof Uint8Array ? await new Response(new Blob([init.body]).stream().pipeThrough(new DecompressionStream('gzip'))).text() : String(init.body);
    events.push(...((JSON.parse(body) as { batch?: Record<string, unknown>[] }).batch ?? []));
    return new Response('{}', { status: 202 });
  };
  delete (globalThis as { __tasalio__?: unknown }).__tasalio__;
  createClient({ key: 'tsl_pk_test', host: 'https://ingest.test', transport, filterBots: false, persistence: 'memory', integrations: [webVitals()] });

  const hero = document.createElement('h1');
  hero.textContent = 'A large heading that becomes the largest contentful paint';
  hero.style.fontSize = '64px';
  document.body.append(hero);
  await new Promise((r) => setTimeout(r, 300));
  const shift = document.createElement('div');
  shift.style.height = '200px';
  document.body.prepend(shift);
  await new Promise((r) => setTimeout(r, 300));

  const button = document.createElement('button');
  button.id = 'slow';
  button.textContent = 'slow';
  button.onclick = () => {
    const end = performance.now() + 120;
    while (performance.now() < end);
  };
  document.body.append(button);
  await userEvent.click(button);
  await new Promise((r) => setTimeout(r, 500));

  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  await flush();
  await getClient()?.close(0);

  const vital = (name: string) => events.find((e) => e['name'] === '$web_vital' && (e['payload'] as Record<string, unknown>)['$metric'] === name)?.['payload'] as Record<string, unknown> | undefined;
  for (const name of ['TTFB', 'FCP', 'LCP', 'CLS', 'INP']) {
    expect(vital(name), name).toMatchObject({ $rating: expect.stringMatching(/^(good|needs-improvement|poor)$/), $metric_id: expect.any(String), $navigation_type: expect.any(String) });
  }
  expect(vital('LCP')).toMatchObject({ $element: expect.stringContaining('h1'), $ttfb: expect.any(Number), $render_delay: expect.any(Number) });
  expect(vital('CLS')!['$value']).toBeGreaterThan(0);
  expect(vital('INP')).toMatchObject({ $element: '#slow', $interaction_type: 'pointer', $processing: expect.any(Number) });
  expect(vital('INP')!['$value']).toBeGreaterThanOrEqual(100);
});
