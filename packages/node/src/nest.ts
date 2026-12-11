import { captureException, isServerError } from '@tasalio/node';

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
    const e = exception as { getStatus?(): number; getResponse?(): unknown; statusCode?: unknown; message?: unknown };
    // What Nest's own filter answers: an HttpException's status, an http-errors error's (a body parser's 400), else 500.
    const http = typeof e?.getStatus !== 'function' && typeof e?.statusCode === 'number' && typeof e.message === 'string';
    const status = typeof e?.getStatus === 'function' ? e.getStatus() : http ? (e.statusCode as number) : 500;
    if (isServerError(exception, status)) captureException(exception, { handled: false, mechanism: 'framework' });
    if (host.getType && host.getType() !== 'http') throw exception;
    const body = typeof e?.getResponse === 'function' ? e.getResponse() : http ? { statusCode: status, message: e.message } : { statusCode: 500, message: 'Internal server error' };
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
