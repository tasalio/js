import { afterEach, describe, expect, it } from 'vitest';
import * as sdk from '../packages/browser/src/index';
import { breadcrumbs } from '../packages/browser/src/integrations';
import { replay } from '../packages/browser/src/replay';
import '../packages/browser/src/recorder';
import fixture from '../spec/fixtures/replay-privacy.json';
import { Ingest, type Props } from './runner';

type Case = { name: string; html: string; options?: Props; config?: Props; then?: Record<string, string[]>[]; never?: string[]; kept?: string[] };
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const $ = (selector: string) => document.querySelector(selector) as HTMLElement;

const act: Record<string, (...a: string[]) => void> = {
  type: (selector, text) => {
    const el = $(selector) as HTMLInputElement;
    el.focus();
    if (el.isContentEditable) el.textContent = text;
    else el.value = text;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text }));
  },
  addClass: (selector, name) => $(selector).classList.add(name),
  setText: (selector, text) => void ($(selector).textContent = text),
  draw: (selector) => {
    const ctx = ($(selector) as HTMLCanvasElement).getContext('2d')!;
    ctx.fillStyle = '#c00';
    ctx.fillRect(2, 2, 30, 30);
  },
  console: (level, text) => (console as unknown as Record<string, (t: string) => void>)[level]!(text),
};

describe('replay-privacy.json', () => {
  afterEach(async () => {
    await sdk.getClient()?.close(0);
    delete (globalThis as { __tasalio__?: unknown }).__tasalio__;
    localStorage.clear();
    sessionStorage.clear();
    document.body.replaceChildren();
  });

  for (const c of fixture.cases as Case[])
    it(c.name, async () => {
      (document.body as unknown as { setHTMLUnsafe(html: string): void }).setHTMLUnsafe(c.html);
      await Promise.all(Array.from(document.querySelectorAll('iframe'), (f) => f.contentDocument?.body?.childNodes.length || new Promise((r) => f.addEventListener('load', r, { once: true }))));
      const ingest = new Ingest([], { body: { replay: c.config ?? {} }, lib: 'tasalio-browser' });
      const client = sdk.createClient({ key: 'tsl_pk_test', host: 'https://ingest.test', transport: ingest.transport, filterBots: false, integrations: [breadcrumbs(), replay({ sampleRate: 1, minimumDurationMs: 0, ...c.options })] } as sdk.BrowserOptions);
      await client.ready;
      for (let i = 0; i < 50 && !client.replayId; i++) await settle(20);
      expect(client.replayId, 'recording started').toBeTruthy();
      await settle();
      document.body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 5, clientY: 5 }));
      for (const step of c.then ?? []) for (const [name, args] of Object.entries(step)) act[name]!(...args);
      await settle(600);
      await sdk.flush();
      const recorded = ingest.requests.filter((r) => r.path === '/v1/replay').map((r) => r.text).join('\n');
      expect(recorded.length, 'a segment was sent').toBeGreaterThan(0);
      for (const text of c.never ?? []) expect(recorded.includes(text), `never ${text}: ${recorded.slice(Math.max(0, recorded.indexOf(text) - 300), recorded.indexOf(text) + 200)}`).toBe(false);
      for (const text of c.kept ?? []) expect(recorded, `kept ${text}`).toContain(text);
    });
});
