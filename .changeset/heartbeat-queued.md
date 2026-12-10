---
'@tasalio/node': patch
---

`withHeartbeat` no longer waits on its pings: `start` and `ok` or `fail` are queued and sent in order, once each, and `flush()` and `close()` cover them. Before, a slow ingest added up to `requestTimeoutMs` at each end of every job.
