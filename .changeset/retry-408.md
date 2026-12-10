---
'@tasalio/browser': patch
'@tasalio/node': patch
---

A `408 Request Timeout` from ingest or a proxy is retried like a `503`. Before, the batch was dropped as refused.
