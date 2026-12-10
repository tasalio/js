---
'@tasalio/browser': patch
'@tasalio/react-native': patch
---

`optOut()`, here or in another tab, drops every queued record that carries a user, device or session id, a pending retry included, and counts them in the client report with the reason `consent`. Before, it deleted only the stored queue, and the records in memory were still sent with the old ids.
