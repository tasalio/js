---
'@tasalio/browser': patch
'@tasalio/react-native': patch
---

The client rate limit refills on a monotonic clock, and a clock that goes back never blocks it. Before, a device clock moved back stopped events and errors for as long as it had moved.
