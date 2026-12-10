---
'@tasalio/node': patch
---

A log body, stack or attribute cut at its limit is cut by UTF-8 bytes on a character boundary. Before, a cut through an emoji left half of it, and ingest refused the whole batch of logs.
