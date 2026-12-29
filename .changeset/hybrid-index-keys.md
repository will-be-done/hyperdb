---
"@will-be-done/hyperdb": minor
---

HybridDB can preload only the keys of chosen btree indexes (`preloadIndexKeys`), so a scan over a range that no stored row falls in is answered from memory instead of the primary store.
