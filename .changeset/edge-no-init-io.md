---
'@tasalio/node': patch
---

The edge build (`@tasalio/node/edge`, and `@tasalio/node` on Workers) does no I/O and starts no timer in `init()`: it reads `/v1/config` inside the first request `withTasalio` handles, through `waitUntil` where there is one. Before, `init()` at a Worker's global scope fetched and set a timer there, which Workers refuse.
