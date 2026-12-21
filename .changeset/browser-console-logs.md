---
"@tasalio/browser": minor
---

`consoleLogs()` from `@tasalio/browser/console-logs` sends what the page writes to the console as logs of the session, once the project turns on Keep browser console lines: at most 1,000 lines a page view, redacted as breadcrumbs are. `logs: false` never sends them. The Node SDK's OTLP routes now come from `@tasalio/core/otlp`.
