import { track as coreTrack } from '@tasalio/core/client';
import type { Integration } from '@tasalio/core/options';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AppState, Dimensions, Platform } from 'react-native';
import { captureException, errors, getClient, network, start, type MobileClient, type MobileOptions, type Storage } from './client';

export * from './client';
export type { Breadcrumb, CommonOptions, EventName, EventProps, Integration, Pattern, TasalioEvents } from '@tasalio/core/options';
export type { Consent } from '@tasalio/core/device';
export type { Hint } from '@tasalio/core/errors';
export { VERSION } from './version';

type Modules = Record<string, Record<string, unknown> | undefined>;

/** The app, its build and the device, from React Native and, where present, Expo's modules (no import, so Expo Go and bare apps both work). */
function about(): Record<string, unknown> {
  const m = ((globalThis as { expo?: { modules?: Modules } }).expo?.modules ?? {}) as Modules;
  const app = m['ExpoApplication'];
  const updates = m['ExpoUpdates'];
  const expoGo = m['ExponentConstants']?.['executionEnvironment'] === 'storeClient';
  const version = expoGo ? undefined : app?.['nativeApplicationVersion'];
  const build = expoGo ? undefined : app?.['nativeBuildVersion'];
  const update = updates?.['isEmbeddedLaunch'] === false ? updates['updateId'] : undefined;
  const constants = Platform.constants as { Release?: string; Model?: string; uiMode?: string };
  const { width, height } = Dimensions.get('screen');
  return {
    $os: Platform.OS === 'ios' ? 'iOS' : Platform.OS === 'android' ? 'Android' : Platform.OS,
    $os_version: String(constants.Release ?? Platform.Version),
    $device: (Platform.OS === 'ios' && Platform.isPad) || constants.uiMode === 'tablet' ? 'tablet' : 'mobile',
    $screen_width: Math.round(width),
    $screen_height: Math.round(height),
    ...(version ? { $app_version: version, $app_build: build } : {}),
    ...(update ? { $update_id: update } : {}),
    $release: process.env.EXPO_PUBLIC_TASALIO_RELEASE || update || (version ? `${version}+${build}` : undefined),
  };
}

/** AsyncStorage if the app installed it, found at run time so it is never a dependency; Metro skips a missing optional import. */
async function asyncStorage(): Promise<Storage | undefined> {
  try {
    // `as string`: the module may be absent, so it has no types to check against
    const m = (await import('@react-native-async-storage/async-storage' as string)) as { default?: Storage } & Storage;
    return typeof m.default?.getItem === 'function' ? m.default : typeof m.getItem === 'function' ? m : undefined;
  } catch {
    return undefined;
  }
}

/** `$app_open` at start and on return from the background, `$app_background` on leaving; a background flushes and saves the queue. */
export const lifecycle = (): Integration => ({
  name: 'lifecycle',
  setup: ((c: MobileClient) => {
    let away = AppState.currentState === 'background';
    if (!away) coreTrack(c, '$app_open', { $from_background: false }, undefined, true);
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active' && away) {
        away = false;
        c.d?.online();
        coreTrack(c, '$app_open', { $from_background: true }, undefined, true);
      } else if (next === 'background' && !away) {
        away = true;
        coreTrack(c, '$app_background', {}, undefined, true);
        c.save();
        void c.flush();
      }
    });
    return () => sub.remove();
  }) as Integration['setup'],
});

/**
 * Starts Tasalio in the app. Never throws; with no key it does nothing and says so once.
 * Reads `EXPO_PUBLIC_TASALIO_KEY` when no key is given. Defaults: errors, lifecycle and network.
 */
export function init(options: MobileOptions = {}): MobileClient {
  const { storage, ...o } = { key: process.env.EXPO_PUBLIC_TASALIO_KEY, ...options };
  let info: Record<string, unknown> = {};
  try {
    info = about();
  } catch {
    // a platform without these constants sends less context
  }
  const { $release, ...context } = info;
  return start({ ...($release && !o.release ? { release: $release } : {}), ...o }, storage ?? asyncStorage(), context, [errors(), lifecycle(), network()]);
}

interface BoundaryProps {
  children?: ReactNode;
  fallback?: ReactNode | ((props: { error: unknown; reset: () => void }) => ReactNode);
}

/** Sends what it catches and renders `fallback` instead of the broken tree. */
export class ErrorBoundary extends Component<BoundaryProps, { error: unknown; failed: boolean }> {
  override state = { error: null as unknown, failed: false };
  static getDerivedStateFromError(error: unknown) {
    return { error, failed: true };
  }
  override componentDidCatch(error: unknown, info: ErrorInfo) {
    captureException(error, { handled: true, mechanism: 'framework', context: { react: { componentStack: info.componentStack?.slice(0, 2000) } } });
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    const { fallback } = this.props;
    return typeof fallback === 'function' ? fallback({ error: this.state.error, reset: () => this.setState({ error: null, failed: false }) }) : (fallback ?? null);
  }
}

export { getClient };
