import { createReadableStreamFromReadable } from '@react-router/node';
import { init } from '@tasalio/react-router';
import { isbot } from 'isbot';
import { PassThrough } from 'node:stream';
import { renderToPipeableStream } from 'react-dom/server';
import { ServerRouter, type EntryContext } from 'react-router';

export { handleError, instrumentations } from '@tasalio/react-router';

init({ host: process.env.INGEST, flushIntervalMs: 500, service: 'rr-app' });

export default function handleRequest(request: Request, status: number, headers: Headers, context: EntryContext) {
  return new Promise<Response>((resolve, reject) => {
    const ready = isbot(request.headers.get('user-agent') ?? '') || context.isSpaMode ? 'onAllReady' : 'onShellReady';
    const { pipe } = renderToPipeableStream(<ServerRouter context={context} url={request.url} />, {
      [ready]() {
        const body = new PassThrough();
        headers.set('Content-Type', 'text/html');
        resolve(new Response(createReadableStreamFromReadable(body) as unknown as BodyInit, { headers, status }));
        pipe(body);
      },
      onShellError: reject,
    });
  });
}
