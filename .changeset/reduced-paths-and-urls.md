---
'@tasalio/browser': minor
'@tasalio/node': minor
---

Behaviour (spec 1.4.0):

- Every request to ingest carries the key as `Authorization: Bearer <key>`; `X-Tasalio-Key` is gone. Browser requests pay one preflight that ingest lets the browser cache, and a gzipped body says so with `Content-Encoding: gzip`. On page exit the browser sends by `sendBeacon` with the publishable key as `?_k=`, the only place the key still rides in a query; a custom `transport` takes those sends too. The OpenTelemetry exporters `@tasalio/node/otel` and `@tasalio/nextjs` configure carry `Authorization` as well.
- A request's `url.path`, its span name and the error's request path carry the route template, or the path with ids, emails and tokens as `*` when no route is known. Outgoing span URLs and fetch breadcrumb URLs lose their userinfo, query and fragment and have their path reduced the same way; navigation breadcrumbs reduce their paths. Request headers are still never sent.
