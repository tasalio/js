---
'@tasalio/browser': patch
---

Replay records a session that was only buffering once a later page samples it, keeping the buffered minute. Before, a session that started on an unsampled page, or before the project's sample rate went up, never recorded for the rest of the session.
