// Angular with provideTasalio: page views by route template on router navigations, an event, and a
// component error through Angular's ErrorHandler.
import { chromium } from 'playwright';
import { assert, find, freePort, INGEST, run, start, stop, VISITOR } from '../../lib.mjs';

await run('npx', ['ng', 'build', '--define', `INGEST=${JSON.stringify(INGEST)}`], { env: { NG_CLI_ANALYTICS: 'false' } });
const port = await freePort();
const server = await start('node', ['serve.mjs'], { env: { PORT: String(port) } });
const browser = await chromium.launch();
try {
  const page = await browser.newPage(VISITOR);
  await page.goto(`http://localhost:${port}/`);
  await page.click('#user');
  await page.waitForSelector('#title');
  await page.click('#buy');
  await page.click('#crash');
  await page.waitForTimeout(1000);
  await page.close({ runBeforeUnload: true });

  const view = await find('/v1/batch', (e) => e.name === '$pageview' && e.context.$route === '/users/:id', 'a $pageview with the route template');
  assert.ok(view.context.$current_url.endsWith('/users/42'));
  await find('/v1/batch', (e) => e.name === 'bought' && e.device_id === view.device_id, 'the bought event');
  const error = await find('/v1/errors', (e) => e.exceptions[0].value === 'component failed', 'the component error');
  assert.equal(error.mechanism.type, 'framework');
  assert.equal(error.mechanism.handled, false);
  assert.equal(error.context.$route, '/users/:id');
  console.log('angular: route template page views, event, component error through ErrorHandler');
} finally {
  await browser.close();
  stop(server);
}
