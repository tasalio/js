---
'@tasalio/browser': patch
'@tasalio/node': patch
'@tasalio/react-native': patch
---

A stack frame counts as app code only under `http`, `https`, `file`, `blob`, `app`, `capacitor`, `ionic`, `webpack`, `webpack-internal`, `ng` or no scheme at all. Before, frames from `webkit-masked-url://`, in-app browsers (`iabjs://`), other browsers' extensions and `resource://` counted as app code and led the issue's grouping.
