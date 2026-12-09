---
"@will-be-done/hyperdb": minor
"@will-be-done/hyperdb-devtool": minor
---

Traces record whether a command finished without awaiting: `RootTrace.awaited` names the first thing it waited on (a storage read or a write's old-row lookup by table, a transaction that had to wait to begin, or an async commit), and trace rows carry `sync`. An action trace now also covers its commit.

`exposeHyperDBTraces()` adds `globalThis.__hyperdbTraces`, an inspector for agents and tests that answers what the devtool shows: `help()`, `record({ maxTraces })`, `dbs()`, `traces(filter)` with the devtool's filters and sorts, `trace(id)` with SQL-like queries, mutation diffs, and the call tree as text and JSON, and `clear()`. Query, call tree, and mutation formatting moved from the devtool into `@will-be-done/hyperdb/tracing` so both share it.

The devtool shows an `awaited` badge and the await cause in Overview, adds an "Only not in-mem" option, and remembers the selected database across reloads, selecting it once it registers. It now requires `@will-be-done/hyperdb` 0.15.

`HybridDB` serves reads the cache covers without taking its lock, so they no longer wait behind a write transaction or a read that loads from storage. They return the last committed state. Only reads that go to the primary still wait for the lock.
