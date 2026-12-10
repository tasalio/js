---
'@tasalio/browser': patch
---

While replay records, what the page's own calls to `insertRule`, `deleteRule`, `replaceSync`, `setProperty` and the other stylesheet methods the recorder watches throw reaches the page as it would without replay. Before, every error but a `DOMException` was swallowed, so a call that should have thrown a `TypeError` returned nothing.
