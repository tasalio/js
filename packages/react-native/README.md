# @tasalio/react-native

Tasalio for React Native and Expo: errors, events, screens, sessions and an offline queue. JavaScript only, so it runs in Expo Go. MIT.

```sh
npx expo install @tasalio/react-native
```

```tsx
// app/_layout.tsx (EXPO_PUBLIC_TASALIO_KEY = the public key; never put the secret key in an app)
import { init } from '@tasalio/react-native';
import { useTasalioScreens } from '@tasalio/react-native/expo-router';
init();

export default function Layout() {
  useTasalioScreens();
  return <Stack />;
}
```

With React Navigation instead of Expo Router: `<NavigationContainer ref={ref} onReady={() => trackNavigation(ref)}>`. With Wix react-native-navigation: `Navigation.events().registerComponentDidAppearListener(({ componentName }) => screen(componentName))`.

- **Screens:** a `$screen` per route, named by the file route (`/users/[id]`, groups left out) or the React Navigation route name. It is `$route` on everything after it.
- **Lifecycle:** `$app_open` (with `$from_background`) and `$app_background`. Going to the background saves and sends the queue.
- **Errors:** uncaught errors through `ErrorUtils`, React 19 render errors no boundary caught, and, on Hermes, unhandled promise rejections. The handlers go in when `init` runs, so a crash at startup is kept and sent once storage is read. A crash waits up to 2 s for the queue to be written and sent before the app closes. `<ErrorBoundary fallback={...}>` reports render errors with the component stack.
- **Breadcrumbs:** console lines and requests, kept with the next error.
- **Offline:** records wait in storage (`tsl_q`) until a send works, across restarts, for up to 7 days.
- **Sessions:** each cold start is a new session; coming back from the background within 30 minutes keeps it.
- **Identity:** `tsl_did`, `tsl_uid`, `tsl_props` and `tsl_consent` in storage. Call `reset()` on logout.
- **Your API:** requests to `tracePropagationTargets` carry `traceparent` and `baggage`, so a backend on `@tasalio/node` joins the app's trace, device and session.

## Storage

Identity and the unsent queue are kept between launches in `storage`: anything with `getItem`, `setItem` and `removeItem` that return promises, such as AsyncStorage or an MMKV wrapper. The queue can reach 1 MB, so use a store without a small value limit (not `expo-secure-store`).

Without `storage`, the SDK uses `@react-native-async-storage/async-storage` if your app has it installed. Otherwise it keeps everything in memory until the app closes and logs one warning. `persistence: 'memory'` keeps nothing on purpose.

## Releases and source maps

The release is `EXPO_PUBLIC_TASALIO_RELEASE` if set, else the EAS Update id when running an update, else `<version>+<build>`. Expo Go has no release.

Hermes stack frames name the bundle (`app:///index.android.bundle`). Upload the bundle's source map under the same release:

- **EAS Update:** `npx expo export --source-maps`, then upload `dist/_expo/static/js/<platform>/*.map` with the update id as the release.
- **EAS Build or a bare app:** Metro writes the map during the release build (`SOURCEMAP_FILE` on iOS, `android/app/build/generated/sourcemaps` on Android). Upload it with `<version>+<build>` as the release.

Each frame names the bundle, `app:///main.jsbundle` on iOS and `app:///index.android.bundle` on Android, whatever path an update ran from. When the bundle carries a debug id, every frame gets it.

## API and options

The same calls as `@tasalio/browser` (`track`, `identify`, `reset`, `register`, `captureException`, `setUser`, `setTag`, `addBreadcrumb`, `optIn`, `optOut`, `flush`, `close`, `getDeviceId`, `getSessionId`), plus `screen(name)` and `trackNavigation(ref)`. The options are the browser's shared ones (`key`, `host`, `enabled`, `debug`, `release`, `environment` (`development` under `__DEV__` when unset), sample rates, `consent`, `cookielessMode`, session timeouts, `before*` hooks, `ignoreErrors`, `redactedKeys`, `tracePropagationTargets`, `integrations`, `defaultIntegrations`, queue and timeout settings, `logger`, `transport`), plus `storage` and `persistence: 'storage' | 'memory'`.

Default integrations: errors, lifecycle, network and console breadcrumbs. `consent: 'pending'` sends events without identity until `optIn()`. A failing ingest (down, slow, 500, 429, 413, garbage) never reaches the app: calls return at once and nothing throws.

Each record carries the OS and version, device model and manufacturer, emulator, locale, time zone, screen size, app version and build, and for EAS Updates the update id, channel, runtime version and emergency launches.

## Overhead

The SDK shares its core with `@tasalio/browser`, whose numbers are measured in `scripts/bench-browser.mjs`: a `track()` costs about 34 µs and the queue at its cap about 1 MB.

## Support

- React Native 0.76 and newer, Hermes or JSC, the New Architecture and the old one; Expo SDK 52 and newer, including Expo Go. JavaScript only: no native module, no pod install.
- Before 1.0 a minor release may change the public API, and the changelog lists each change. From 1.0, semver: a breaking change only in a major release.

