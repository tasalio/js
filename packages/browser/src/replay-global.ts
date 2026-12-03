import { replay } from './replay';

const w = window as { Tasalio?: { addIntegration(i: unknown): void }; TasalioReplay?: unknown };
const script = document.currentScript as HTMLScriptElement | null;
const num = (name: string) => (script?.dataset[name] ? Number(script.dataset[name]) : undefined);
w.TasalioReplay = replay;
w.Tasalio?.addIntegration(replay({ sampleRate: num('sampleRate'), onErrorSampleRate: num('onErrorSampleRate') }));
