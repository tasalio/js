# @tasalio/react-native

Tasalio for React Native and Expo: errors, events, screens, sessions and an offline queue. JavaScript only, so it runs in Expo Go. MIT.

```sh
npx expo install @tasalio/react-native @react-native-async-storage/async-storage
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

With React Navigation instead of Expo Router: `<NavigationContainer ref={ref} onReady={() => trackNavigation(ref)}>`.

- **Screens:** a `$screen` per route, named by the file route (`/users/[id]`, groups left out) or the React Navigation route name. It is `$route` on everything after it.
- **Lifecycle:** `$app_open` (with `$from_background`) and `$app_background`. Going to the background saves and sends the queue.
- **Errors:** uncaught errors through `ErrorUtils` and, on Hermes, unhandled promise rejections. `<ErrorBoundary fallback={...}>` reports render errors.
- **Offline:** records wait in AsyncStorage (`tsl_q`) until a send works, across restarts, for up to 7 days.
- **Identity:** `tsl_did`, `tsl_ses`, `tsl_uid`, `tsl_props` and `tsl_consent` in AsyncStorage. Call `reset()` on logout.
- **Your API:** requests to `tracePropagationTargets` carry `traceparent` and `baggage`, so a backend on `@tasalio/node` joins the app's trace, device and session.

## Releases and source maps

The release is `EXPO_PUBLIC_TASALIO_RELEASE` if set, else the EAS Update id when running an update, else `<version>+<build>`. Expo Go has no release.

Hermes stack frames name the bundle (`app:///index.android.bundle`). Upload the bundle's source map under the same release:

- **EAS Update:** `npx expo export --source-maps`, then upload `dist/_expo/static/js/<platform>/*.map` with the update id as the release.
- **EAS Build or a bare app:** Metro writes the map during the release build (`SOURCEMAP_FILE` on iOS, `android/app/build/generated/sourcemaps` on Android). Upload it with `<version>+<build>` as the release.
