---
'@tasalio/browser': patch
'@tasalio/node': patch
'@tasalio/react-native': patch
---

Traits (`identify`, `setTraits`) and the tags passed to one `captureException` go through the same `redactedKeys` list as properties, context, breadcrumbs, attributes and registered properties: a matching key's value becomes `[Filtered]`. Before, both were sent as given.
