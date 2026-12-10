---
'@tasalio/nextjs': patch
---

The tunnel is a route handler, `export const { GET, POST } = tunnel()` in `app/t/[...path]/route.ts`, that forwards only the body, `Content-Type`, `Content-Encoding` and the key (`Authorization`, or `?_k=` from a beacon), never the visitor's cookies or other headers, and answers `503` when ingest cannot be reached, which the browser SDK retries. `withTasalio({ tunnelRoute })` no longer adds a rewrite: a rewrite forwarded the visitor's first-party cookies, session cookies included, to ingest, and showed an unreachable ingest as a `500` on your domain.
