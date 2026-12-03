import { captureException } from '@tasalio/node';

interface Host {
  getType?(): string;
  switchToHttp(): { getResponse(): Record<string, unknown> };
}

/**
 * `app.useGlobalFilters(new TasalioExceptionFilter())`: server errors are reported, then answered as
 * Nest answers them (`{ statusCode, message }`), with Express or Fastify underneath.
 */
export class TasalioExceptionFilter {
  catch(exception: unknown, host: Host): void {
    const e = exception as { getStatus?(): number; getResponse?(): unknown; message?: string };
    const status = typeof e?.getStatus === 'function' ? e.getStatus() : 500;
    if (status >= 500) captureException(exception, { handled: false, mechanism: 'framework' });
    if (host.getType && host.getType() !== 'http') throw exception;
    const body = typeof e?.getResponse === 'function' ? e.getResponse() : { statusCode: 500, message: 'Internal server error' };
    const res = host.switchToHttp().getResponse() as { headersSent?: boolean; sent?: boolean; status?(s: number): { json?(b: unknown): unknown; send?(b: unknown): unknown }; code?(s: number): { send(b: unknown): unknown } };
    if (res.headersSent || res.sent) return;
    if (typeof res.code === 'function') res.code(status).send(body);
    else {
      const r = res.status?.(status);
      if (r?.json) r.json(body);
      else r?.send?.(body);
    }
  }
}
