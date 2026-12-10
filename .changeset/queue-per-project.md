---
'@tasalio/browser': patch
---

The unsent queue a page persists is keyed by project key and host (`tsl_q_<project>_<tab>`), and a page adopts only its own project's. Before, a page adopted every `tsl_q_*` slot on the origin and sent another project's records under its own key.
