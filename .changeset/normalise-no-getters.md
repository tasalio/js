---
'@tasalio/browser': patch
'@tasalio/node': patch
'@tasalio/react-native': patch
---

Properties, context and attributes are copied from stored values only: a getter becomes `[Getter]` and a proxy's `get` trap never runs. Before, normalising a value ran the app's getters and proxy traps, with whatever side effects they had.
