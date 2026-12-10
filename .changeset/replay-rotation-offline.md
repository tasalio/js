---
'@tasalio/browser': patch
---

Replay goes on across a session rotation and `reset()`: the last segment goes under the ids it was recorded with, then the new session records under a new `replay_id` from a full snapshot when it is sampled or buffered. Before, recording stopped for the rest of the page. Segments that fail while the browser is offline wait for it to come back online, within the 20 MiB unsent cap, instead of being dropped after three tries.
