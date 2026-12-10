---
'@tasalio/node': patch
---

`checkIn(token, exitCode)` sends a failure for an exit code that is not an integer from 0 to 255: `-1`, `NaN`, `256`, `1.5`, or `null` from a process killed by a signal. Before, those were clamped to `0` and counted as a success.
