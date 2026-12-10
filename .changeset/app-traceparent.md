---
'@tasalio/browser': patch
'@tasalio/react-native': patch
---

A request that already carries the app's own `traceparent` keeps it: the SDK adds only its `baggage`. Before, fetch replaced the app's `traceparent` with the SDK's, and XMLHttpRequest merged the two into one invalid header.
