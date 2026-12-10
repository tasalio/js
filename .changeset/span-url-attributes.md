---
'@tasalio/node': patch
---

Spans exported through `@tasalio/node/otel`, `@tasalio/nextjs/otel` or `redactExporter`, and the SDK's own spans after `beforeSendSpan`, send `url.full` and `http.url` reduced as URLs and `url.path` and `http.target` reduced as paths: token-like segments become `*` and the query goes. `url.query` passes the value patterns, so credentials, card numbers and IBANs become `[Filtered]`.
