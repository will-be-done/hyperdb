---
"@will-be-done/hyperdb": patch
---

The IndexedDB driver no longer aborts a shared readonly transaction when one
scan on it fails or reopens it, so concurrent scans on it finish instead of
failing with `AbortError`.
