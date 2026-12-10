---
'@tasalio/node': patch
---

Source context lines on an error are cut to 256 UTF-8 bytes on a character boundary. Before, a cut through an emoji left half of it, and ingest refused the error.
