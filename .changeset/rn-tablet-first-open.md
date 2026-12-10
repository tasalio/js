---
'@tasalio/react-native': patch
---

An Android tablet reports `$device: 'tablet'`: a screen whose smaller side is 600 dp or more, or one Expo's `deviceType` calls a tablet. Before, every Android device was `mobile`. An app launched in the background sends its first `$app_open` with `$from_background: false` when it first comes to the front, not `true`.
