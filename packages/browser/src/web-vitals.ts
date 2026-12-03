import { track } from '@tasalio/core/client';
import type { Integration } from '@tasalio/core/options';
import { onCLS, onFCP, onINP, onLCP, onTTFB, type MetricWithAttribution } from 'web-vitals/attribution';
import type { BrowserClient } from './client';

const round = (n: number | undefined) => (typeof n === 'number' ? Math.round(n * 1000) / 1000 : undefined);

/** `$web_vital` for LCP, INP, CLS, FCP and TTFB, with what caused each (api.md section 5.6). */
export const webVitals = (): Integration => ({
  name: 'webVitals',
  setup: ((c: BrowserClient) => {
    const send = (m: MetricWithAttribution) => {
      const a = m.attribution as unknown as Record<string, unknown>;
      const props: Record<string, unknown> = { $metric: m.name, $value: round(m.value), $rating: m.rating, $metric_id: m.id, $navigation_type: m.navigationType };
      if (m.name === 'LCP') Object.assign(props, { $element: a['target'], $url: String(a['url'] ?? '').split(/[?#]/)[0], $ttfb: round(a['timeToFirstByte'] as number), $load_delay: round(a['resourceLoadDelay'] as number), $load_duration: round(a['resourceLoadDuration'] as number), $render_delay: round(a['elementRenderDelay'] as number) });
      if (m.name === 'INP') {
        const script = (a['longestScript'] as { entry?: { sourceURL?: string; invoker?: string } } | undefined)?.entry;
        Object.assign(props, { $element: a['interactionTarget'], $interaction_type: a['interactionType'], $input_delay: round(a['inputDelay'] as number), $processing: round(a['processingDuration'] as number), $presentation_delay: round(a['presentationDelay'] as number), $script: script ? `${script.invoker ?? ''} ${String(script.sourceURL ?? '').split(/[?#]/)[0]}`.trim() : undefined });
      }
      if (m.name === 'CLS') props['$element'] = a['largestShiftTarget'];
      track(c, '$web_vital', props, undefined, true);
    };
    for (const on of [onLCP, onINP, onCLS, onFCP, onTTFB]) on(send);
  }) as Integration['setup'],
});
