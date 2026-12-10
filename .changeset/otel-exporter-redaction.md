---
'@tasalio/node': patch
'@tasalio/nextjs': patch
---

Spans and logs sent through the OpenTelemetry exporters that `@tasalio/node/otel` and `@tasalio/nextjs/otel` set up go through `redactedKeys` like every other surface, keeping a record's own `user.id`, `session.id` and `device.id`. `ServerClient.redactExporter(exporter)` does the same for an exporter you configure yourself. Before, their attributes were sent as given.
