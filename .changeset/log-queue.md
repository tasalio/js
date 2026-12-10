---
'@tasalio/node': patch
---

Logs and spans fill their own queue, up to `maxQueueSize` and the byte cap, and push out only older logs and spans. Before, a logging loop pushed queued events and identifies out first.
