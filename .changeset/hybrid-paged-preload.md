---
"@will-be-done/hyperdb": minor
---

`HybridDB.preloadTables` takes an optional `pageSize` per table. The table loads that many rows at a time and releases the lock between pages, so reads and writes run during a background preload instead of waiting for it.
