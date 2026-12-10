import { now } from './util';

export type Level = 'debug' | 'info' | 'warn' | 'error';
export type Logger = Partial<Record<Level, (message: string) => void>>;

/** The SDK's own voice: once per cause per minute, never throwing, never recursing. */
export class Log {
  private seen = new Map<string, number>();
  /** While the SDK writes a line of its own, which a logger hook must not send back as a record. */
  busy = false;

  constructor(
    public verbose = false,
    private out: Logger = typeof console === 'undefined' ? {} : console,
  ) {}

  debug(message: string): void {
    if (this.verbose) this.emit('debug', message);
  }

  warn(message: string, cause = message): void {
    if (this.fresh(cause)) this.emit('warn', message);
  }

  error(message: string, cause = message): void {
    if (this.fresh(cause)) this.emit('error', message);
  }

  private fresh(cause: string): boolean {
    const t = now();
    const last = this.seen.get(cause);
    if (last !== undefined && t - last < 60_000) return this.verbose;
    if (this.seen.size > 200) this.seen.clear();
    this.seen.set(cause, t);
    return true;
  }

  private emit(level: Level, message: string): void {
    if (this.busy) return;
    this.busy = true;
    try {
      const fn = this.out[level];
      if (typeof fn === 'function') fn.call(this.out, `[tasalio] ${message}`);
    } catch {
      // the app's logger failed; there is nowhere left to say so
    } finally {
      this.busy = false;
    }
  }
}
