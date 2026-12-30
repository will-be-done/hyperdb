---
"@will-be-done/hyperdb": minor
---

`HybridDB` cache misses outside transactions read the primary without the lock,
so writes no longer wait for them. The rows enter the cache only when nothing
changed those rows in the cache during the read and no write transaction holds
the lock; otherwise they answer the read and stay out of the cache.
