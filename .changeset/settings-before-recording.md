---
"@tasalio/browser": patch
---

Replay records only once the project's settings were read. When `/v1/config` could not be, it recorded without the project's masking, blocked elements and excluded pages; now that page view is not recorded, and click text is left out until the settings are there, except inside `tsl-unmask`.
