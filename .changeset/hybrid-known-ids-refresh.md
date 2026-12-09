---
"@will-be-done/hyperdb": minor
---

HybridDB can preload only a table's stored IDs (`preloadIds`), so lookups of unknown IDs skip the primary store, and can reread rows another writer changed (`refresh`), in one readonly transaction where the driver supports one, replacing their cached copies and notifying subscribers.
