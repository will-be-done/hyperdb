# @will-be-done/hyperdb-devtool

## 0.5.0

### Minor Changes

- 6d6c334: Traces record whether a command finished without awaiting: `RootTrace.awaited` names the first thing it waited on (a storage read or a write's old-row lookup by table, a transaction that had to wait to begin, or an async commit), and trace rows carry `sync`. An action trace now also covers its commit.

  `exposeHyperDBTraces()` adds `globalThis.__hyperdbTraces`, an inspector for agents and tests that answers what the devtool shows: `help()`, `record({ maxTraces })`, `dbs()`, `traces(filter)` with the devtool's filters and sorts, `trace(id)` with SQL-like queries, mutation diffs, and the call tree as text and JSON, and `clear()`. Query, call tree, and mutation formatting moved from the devtool into `@will-be-done/hyperdb/tracing` so both share it.

  The devtool shows an `awaited` badge and the await cause in Overview, adds an "Only not in-mem" option, and remembers the selected database across reloads, selecting it once it registers. It now requires `@will-be-done/hyperdb` 0.15.

  `HybridDB` serves reads the cache covers without taking its lock, so they no longer wait behind a write transaction or a read that loads from storage. They return the last committed state. Only reads that go to the primary still wait for the lock.

## 0.4.13

### Patch Changes

- Updated dependencies [464ad5f]
- Updated dependencies [cb5408a]
  - @will-be-done/hyperdb@0.11.0

## 0.4.12

### Patch Changes

- 47197fc: The database picker drops a DB after `close()` unregisters it, unless the trace list still holds traces from it. Previously a closed DB stayed listed until the page reloaded.

## 0.4.11

### Patch Changes

- 5a91f9d: Build the devtool with `strict` TypeScript and type-check its tests.
- 3c3b146: Annotate internal trace selectors with `SelectorGenerator` for HyperDB's typed yields.
- Updated dependencies [f8a7869]
- Updated dependencies [14292f3]
- Updated dependencies [ed8de5c]
- Updated dependencies [7df9c0a]
- Updated dependencies [8b9e77d]
- Updated dependencies [0f3a95a]
- Updated dependencies [1bb3535]
- Updated dependencies [4f587f3]
- Updated dependencies [65de217]
- Updated dependencies [ecd16b5]
- Updated dependencies [d57483a]
- Updated dependencies [2b80a2a]
- Updated dependencies [e6e2e49]
- Updated dependencies [12754ed]
- Updated dependencies [5a91f9d]
- Updated dependencies [3c3b146]
- Updated dependencies [14ac4be]
- Updated dependencies [39fe6ef]
  - @will-be-done/hyperdb@0.10.0

## 0.4.10

### Patch Changes

- Updated dependencies [3f38453]
  - @will-be-done/hyperdb@0.9.0

## 0.4.9

### Patch Changes

- Updated dependencies [f72c65d]
- Updated dependencies [cdcc610]
  - @will-be-done/hyperdb@0.8.0

## 0.4.8

### Patch Changes

- Updated dependencies
  - @will-be-done/hyperdb@0.7.0

## 0.4.7

### Patch Changes

- Updated dependencies [266b765]
  - @will-be-done/hyperdb@0.6.0

## 0.4.6

### Patch Changes

- Updated dependencies [2287298]
  - @will-be-done/hyperdb@0.5.1

## 0.4.5

### Patch Changes

- Updated dependencies [cdb4b1f]
  - @will-be-done/hyperdb@0.5.0

## 0.4.4

### Patch Changes

- Updated dependencies [a003875]
  - @will-be-done/hyperdb@0.4.4

## 0.4.3

### Patch Changes

- Updated dependencies [53a6916]
- Updated dependencies [0678e07]
  - @will-be-done/hyperdb@0.4.3

## 0.4.2

### Patch Changes

- Updated dependencies [b39fb14]
  - @will-be-done/hyperdb@0.4.2

## 0.4.1

### Patch Changes

- Updated dependencies [dbe309d]
  - @will-be-done/hyperdb@0.4.1

## 0.4.0

### Minor Changes

- ef8ff80: improve hook

### Patch Changes

- Updated dependencies [ef8ff80]
- Updated dependencies [7a6c691]
  - @will-be-done/hyperdb@0.4.0

## 0.3.0

### Minor Changes

- eab2183: Added uniqhash, delayed persist. Added "in-mem" label to devtool traces

### Patch Changes

- Updated dependencies [eab2183]
  - @will-be-done/hyperdb@0.3.0

## 0.2.0

### Minor Changes

- efb7ce0: Add hybriddb + better selector + preloader

### Patch Changes

- Updated dependencies [efb7ce0]
  - @will-be-done/hyperdb@0.2.0

## 0.1.0

### Minor Changes

- cb0c89d: add HybridDB runtime. Improve react hooks

### Patch Changes

- Updated dependencies [cb0c89d]
  - @will-be-done/hyperdb@0.1.0

## 0.0.4

### Patch Changes

- 609ca09: bump version
- Updated dependencies [609ca09]
  - @will-be-done/hyperdb@0.0.4

## 0.0.3

### Patch Changes

- dbc1b5d: version bump check
- Updated dependencies [dbc1b5d]
  - @will-be-done/hyperdb@0.0.3

## 0.0.2

### Patch Changes

- Updated dependencies [a40fe17]
  - @will-be-done/hyperdb@0.0.2

## 0.0.1

### Patch Changes

- 216ccbd: Move the React devtool into a standalone package and remove the goober dependency from HyperDB core.
- Updated dependencies [19096b0]
- Updated dependencies [216ccbd]
  - @will-be-done/hyperdb@0.0.1
