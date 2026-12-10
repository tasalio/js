---
'@tasalio/node': patch
---

A span's or log's own `user.id`, `session.id` and `device.id` are kept as they are while every other attribute goes through `redactedKeys`, so a `session.id` set as an attribute is never `[Filtered]` and the record stays linked to its session.
