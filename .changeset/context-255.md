---
'@tasalio/browser': patch
---

The page context an event carries (`$current_url`, `$referrer`, UTM parameters and the rest) is cut to 255 UTF-8 bytes, never inside a character or a `%XX` escape. Before, a page address over 255 bytes made ingest refuse the whole event.
