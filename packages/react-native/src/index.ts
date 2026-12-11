import { track as coreTrack } from '@tasalio/core/client';
import { withComponents } from '@tasalio/core/errors';
import type { Integration } from '@tasalio/core/options';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AppState, Dimensions, Linking, Platform } from 'react-native';
import { breadcrumbs, captureException, deepLink, errors, getClient, launches, network, start, type ExceptionsManager, type MobileClient, type MobileOptions, type Storage } from './client';

declare const __DEV__: boolean | undefined;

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
  // iOS reports the update id in capitals, Android in lower case: one release either way.
  const update = updates?.['isEmbeddedLaunch'] === false ? String(updates['updateId'] ?? '').toLowerCase() || undefined : undefined;
  const device = m['ExpoDevice'];
  const constants = Platform.constants as { Release?: string; Model?: string; Manufacturer?: string };
  const { width, height } = Dimensions.get(Platform.OS === 'ios' ? 'window' : 'screen');
  const intl = Intl.DateTimeFormat().resolvedOptions();
  return {
    $os: Platform.OS === 'ios' ? 'iOS' : Platform.OS === 'android' ? 'Android' : Platform.OS,
    $os_version: String(constants.Release ?? Platform.Version),
    // Android has no tablet flag: one is a screen whose smaller side is 600 dp or more. Expo's DeviceType 2 is a tablet.
    $device: device?.['deviceType'] === 2 || (Platform.OS === 'ios' ? Platform.isPad : Platform.OS === 'android' && Math.min(width, height) >= 600) ? 'tablet' : 'mobile',
    $screen_width: Math.round(width),
    $screen_height: Math.round(height),
    ...(version ? { $app_version: version, $app_build: build } : {}),
    ...(update ? { $update_id: update } : {}),
    ...(updates?.['channel'] ? { $update_channel: updates['channel'] } : {}),
    ...(updates?.['runtimeVersion'] ? { $runtime_version: updates['runtimeVersion'] } : {}),
    ...(updates?.['isEmergencyLaunch'] ? { $is_emergency_launch: true } : {}),
    $device_model: device?.['modelName'] ?? constants.Model,
    $device_manufacturer: device?.['manufacturer'] ?? constants.Manufacturer,
    ...(device?.['isDevice'] === false ? { $is_emulator: true } : {}),
    $locale: intl.locale,
    $timezone: intl.timeZone,
    // What the CLI's Xcode, Gradle and Expo hooks upload under (spec section 23); an update keeps it.
    $release: version && build ? `${version}+${build}` : undefined,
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

/**
 * `$app_open` at start and on return from the background, `$app_background` on leaving; a background flushes and saves
 * the queue. `$deep_link` for the link the app was opened by and each one after.
 */
export const lifecycle = (): Integration => ({
  name: 'lifecycle',
  setup: ((c: MobileClient) => {
    let away = (c.away = AppState.currentState === 'background');
    // A launch in the background (a push, a fetch) opens the app first when it comes to the front.
    let opened = false;
    const open = () => {
      coreTrack(c, '$app_open', { $from_background: opened }, undefined, true);
      opened = true;
    };
    if (!away) open();
    // The screen, the locale and the time zone change while the app runs or waits (spec section 9).
    const refresh = () => {
      try {
        const { $release: _, ...context } = about();
        c.info = context;
      } catch {
        // a platform without these constants keeps what it had
      }
    };
    const turned = Dimensions.addEventListener?.('change', refresh);
    void Linking.getInitialURL().then((url) => url && deepLink(url), () => undefined);
    const linked = Linking.addEventListener('url', ({ url }) => deepLink(url));
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active' && away) {
        away = c.away = false;
        refresh();
        c.d?.online();
        open();
      } else if (next === 'background' && !away) {
        coreTrack(c, '$app_background', {}, undefined, true);
        away = c.away = true;
        c.save();
        void c.flush();
      }
    });
    return () => (sub.remove(), turned?.remove(), linked.remove());
  }) as Integration['setup'],
});

/**
 * Starts Tasalio in the app. Never throws; with no key it does nothing and says so once.
 * Pass `key` from the app's own code, such as `process.env.EXPO_PUBLIC_TASALIO_KEY`: Expo inlines those variables
 * in the app's files only, never in a package. Defaults: errors, launches, lifecycle, network and breadcrumbs.
 */
export function init(options: MobileOptions = {}): MobileClient {
  const { storage, ...o } = options;
  let info: Record<string, unknown> = {};
  try {
    info = about();
  } catch {
    // a platform without these constants sends less context
  }
  const { $release, ...context } = info;
  const dev = typeof __DEV__ !== 'undefined' && __DEV__;
  // Expo Router's static web rendering runs the app in Node: nothing to record there.
  const rendering = Platform.OS === 'web' && typeof window === 'undefined';
  return start(
    { ...(dev && !o.environment ? { environment: 'development' } : {}), ...o, ...($release && !o.release ? { release: $release } : {}), ...(rendering ? { enabled: false } : {}) },
    storage ?? asyncStorage(),
    context,
    [errors(exceptionsManager()), launches(), lifecycle(), network(), breadcrumbs()],
    () =>
      AppState.currentState === 'active'
        ? undefined
        : new Promise((shown) => {
            const sub = AppState.addEventListener('change', (next) => next === 'active' && (sub.remove(), shown()));
          }),
  );
}

/** Imported, not required, so Metro bundles it; on the web, where it cannot load, there is none. */
async function exceptionsManager(): Promise<ExceptionsManager | undefined> {
  try {
    const m = (await import('react-native/Libraries/Core/ExceptionsManager' as string)) as { default?: ExceptionsManager } & ExceptionsManager;
    return m.default ?? m;
  } catch {
    return undefined;
  }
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
    captureException(withComponents(error, info), { handled: this.props.fallback !== undefined, mechanism: 'framework' });
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    const { fallback } = this.props;
    return typeof fallback === 'function' ? fallback({ error: this.state.error, reset: () => this.setState({ error: null, failed: false }) }) : (fallback ?? null);
  }
}

export { getClient };
