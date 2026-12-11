# @tasalio/react-native

Tasalio for React Native and Expo: errors, events, screens, sessions and an offline queue. JavaScript only, so it runs in Expo Go. MIT.

```sh
npx expo install @tasalio/react-native @react-native-async-storage/async-storage
```

AsyncStorage is an optional peer: the SDK keeps identity and unsent records in it between launches, and without it (or [your own `storage`](#storage)) keeps them in memory until the app closes.

```tsx
// app/_layout.tsx (EXPO_PUBLIC_TASALIO_KEY = the public key; never put the secret key in an app)
import { init } from '@tasalio/react-native';
import { useTasalioScreens } from '@tasalio/react-native/expo-router';
// Expo inlines EXPO_PUBLIC_* in the app's own files, never inside a package: pass it from here.
init({ key: process.env.EXPO_PUBLIC_TASALIO_KEY, release: process.env.EXPO_PUBLIC_TASALIO_RELEASE });

export default function Layout() {
  useTasalioScreens();
  return <Stack />;
}
```

With React Navigation instead of Expo Router: `<NavigationContainer ref={ref} onReady={() => trackNavigation(ref)}>`. With Wix react-native-navigation: `Navigation.events().registerComponentDidAppearListener(({ componentName }) => screen(componentName))`.

- **Screens:** a `$screen` per route, named by the file route (`/users/[id]`, groups left out) or the React Navigation route name. It is `$route` on everything after it.
- **Lifecycle:** `$app_open` (with `$from_background`) and `$app_background`. Going to the background saves and sends the queue. `$app_install` on the first launch ever, `$app_update` on the first launch of a new version or build (with `$previous_version` and `$previous_build`), neither when storage could not be read. `$deep_link` for each link the app is opened by, with `$url` reduced like a page URL and its `utm_*` parameters in the context; the rest of its query is never sent.
- **Errors:** uncaught errors through `ErrorUtils`, React 19 render errors no boundary caught, and, on Hermes, unhandled promise rejections. The handlers go in when `init` runs, so a crash at startup is kept and sent once storage is read. A crash waits up to 2 s for the queue to be written and sent before the app closes. `<ErrorBoundary fallback={...}>` reports render errors with the component stack.
- **Breadcrumbs:** console lines and requests, kept with the next error.
- **Offline:** records wait in storage (`tsl_q`) until a send works, across restarts, for up to 7 days.
- **Sessions:** each cold start is a new session; coming back from the background within 30 minutes keeps it.
- **Identity:** `tsl_did`, `tsl_uid`, `tsl_props` and `tsl_consent` in storage. Call `reset()` on logout.
- **Your API:** requests to `tracePropagationTargets` carry `traceparent` and `baggage`, so a backend on `@tasalio/node` joins the app's trace, device and session.

## Storage

Identity and the unsent queue are kept between launches in `storage`: anything with `getItem`, `setItem` and `removeItem` that return promises, such as AsyncStorage or an MMKV wrapper. The queue can reach 1 MB, so use a store without a small value limit (not `expo-secure-store`).

The queue is written in segments, so a save writes only what is new, and a fatal crash is one small write before React Native's own handler runs. Storage that cannot be read is not treated as empty: an app woken before the phone's first unlock (a push, a prewarm) waits for the app to come to the front and reads again, so it is never a new device and never writes over the real one. If storage still cannot be read, that launch keeps everything in memory and says so once.

The SDK is JavaScript only, so it cannot keep its storage out of device backups. A restored backup brings the old device id and unsent queue with it; ingest drops records it has already taken by their `event_id`. To make a restore a new device, leave AsyncStorage out of the backup in the app: `android:dataExtractionRules` and `android:fullBackupContent` on Android, `isExcludedFromBackup` on the storage directory on iOS.

Without `storage`, the SDK uses `@react-native-async-storage/async-storage` if your app has it installed. Otherwise it keeps everything in memory until the app closes and logs one warning. `persistence: 'memory'` keeps nothing on purpose.

## Releases and source maps

The release is the `release` you pass, else `<version>+<build>` from `expo-application`: the same name `@tasalio/cli` uploads maps under from its Xcode, Gradle and Expo hooks. An EAS Update keeps the release; its update id is in the context, and its frames resolve by debug id. In a bare app without `expo-application`, JavaScript cannot read the build number: pass it, `init({ release: '1.4.0+57' })`, matching `CFBundleShortVersionString+CFBundleVersion` on iOS and `versionName+versionCode` on Android. If you set `TASALIO_RELEASE` for the CLI, pass the same value as `release`, as above. Expo Go has no release.

Wrap the Metro config with `withTasalioMetro` from `@tasalio/cli/metro` and add `"plugins": ["@tasalio/cli"]` to `app.json` (or the CLI's Xcode and Gradle hooks in a bare app): every release bundle then carries a debug id and its map is uploaded. For `expo export` (EAS Update): `npx @tasalio/cli sourcemaps upload --bundle <bundle> --bundle-sourcemap <map> --release <version>+<build>`.

Each frame names the bundle, `app:///main.jsbundle` on iOS and `app:///index.android.bundle` on Android, whatever path an update ran from. When the bundle carries a debug id, every frame gets it.

## API and options

The same calls as `@tasalio/browser` (`track`, `identify`, `reset`, `register`, `captureException`, `setUser`, `setTag`, `addBreadcrumb`, `optIn`, `optOut`, `flush`, `close`, `getDeviceId`, `getSessionId`), plus `screen(name)` and `trackNavigation(ref)`. A screen name that is a path or a deep link (`/orders/9f8e…`, `myapp://login/magic/7f3a…?token=…`) is sent like a page URL: its `utm_*` parameters are read, then the query goes and token-like segments become `*`. Requests carry at most 50 records (`maxBatchSize`), and an answer from a captive portal or a proxy keeps the queue. The options are the browser's shared ones (`key`, `host`, `enabled`, `debug`, `release`, `environment` (`development` under `__DEV__` when unset), sample rates, `consent`, `cookielessMode`, session timeouts, `before*` hooks, `ignoreErrors`, `redactedKeys`, `tracePropagationTargets`, `integrations`, `defaultIntegrations`, queue and timeout settings, `logger`, `transport`), plus `storage` and `persistence: 'storage' | 'memory'`.

Default integrations: errors, launches (`$app_install`, `$app_update`), lifecycle, network and console breadcrumbs. `consent: 'pending'` sends events without identity until `optIn()`. A failing ingest (down, slow, 500, 429, 413, garbage) never reaches the app: calls return at once and nothing throws.

Each record carries the OS and version, device model and manufacturer, emulator, locale, time zone (`$timezone`), screen size, app version and build apart (`$app_version`, `$app_build`), and for EAS Updates the update id, channel, runtime version and emergency launches. The screen, locale and time zone are read again when the app comes back to the front and when the screen changes.

**Crashes:** uncaught JavaScript errors, React render errors and unhandled promise rejections are captured. Native crashes (Swift, Kotlin, C++), ANRs and out-of-memory kills are not: the SDK has no native module.

## Overhead

The SDK shares its core with `@tasalio/browser`, whose numbers are measured in `scripts/bench-browser.mjs`: a `track()` costs 50 to 90 µs at 4x CPU throttling and the queue at its cap about 1 MB.

## Support

- React Native 0.76 and newer, Hermes or JSC, the New Architecture and the old one; Expo SDK 52 and newer, including Expo Go. JavaScript only: no native module, no pod install.
- Before 1.0 a minor release may change the public API, and the changelog lists each change. From 1.0, semver: a breaking change only in a major release.

