import { OTLP_BODY } from '@tasalio/core/limits';
import type { Integration } from '@tasalio/core/options';
import { logsRoute } from '@tasalio/core/otlp';
import { text as redacted } from '@tasalio/core/redact';
import { isObj, now, type Props } from '@tasalio/core/util';
import type { BrowserClient } from './client';

const SEVERITY: Props = { debug: 5, info: 9, warning: 13, error: 17 };
const attrs = (m: Props) =>
  Object.entries(m)
    .filter(([, v]) => v)
    .map(([key, v]) => ({ key, value: { stringValue: v } }));

/**
 * `integrations: [consoleLogs()]`: the console lines the `breadcrumbs` integration reads become logs of the session,
 * at most 1,000 a page view, once the project keeps them (`console_logs` in `/v1/config`, api.md section 20.1).
 * `logs: false` never sends them.
 */
export const consoleLogs = (): Integration => ({
  name: 'consoleLogs',
  setup: ((c: BrowserClient) => {
    let lines = 0;
    let on = false;
    const resource = JSON.stringify({
      attributes: attrs({ 'service.name': c.o.service, 'service.version': c.o.release, 'deployment.environment.name': c.o.environment, 'telemetry.sdk.name': c.lib, 'telemetry.sdk.version': c.version }),
    });
    const off = [
      c.on('config', (body) => {
        on = c.o.logs && isObj(body) && body['console_logs'] === true;
        if (on && !c.d?.route('log')) c.d?.routes.push(logsRoute('/v1/console', resource, '{"name":"console"}'));
      }),
      c.on('event', (r) => void ((r as Props)['name'] === '$pageview' && (lines = 0))),
      c.on('breadcrumb', (b) => {
        const { category, level, message } = b as Props;
        if (!on || category !== 'console' || typeof message !== 'string' || ++lines > 1000 || !c.allowed('error')) return;
        const who = c.who(false);
        c.submit('log', {
          timeUnixNano: `${Math.round(now() * 1000)}000`,
          severityNumber: SEVERITY[String(level)] ?? 9,
          severityText: level,
          body: { stringValue: redacted(c, message, OTLP_BODY) },
          attributes: attrs({ 'session.id': who.session_id, 'device.id': who.device_id, 'user.id': who.user_id, 'url.full': c.url() }),
        });
      }),
    ];
    return () => off.forEach((f) => f());
  }) as Integration['setup'],
});
