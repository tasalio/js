---
'@tasalio/node': patch
---

With `captureConsole`, the app's own `console` method runs first and capture never throws into it. Before, a value whose `inspect.custom` threw made `console.log` throw before printing, and capture stopped for the rest of the process.
