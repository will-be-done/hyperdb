---
title: The DB Runtime
description: DB, SubscribableDB, HybridDB, PreloadedHybridDB, transactions, lifecycle hooks, and traits.
sidebar:
  order: 1
---

The runtime ties tables to a [storage driver](/runtime/drivers/) and executes
commands.

## Which runtime should I use?

| Runtime shape                          | Use when                                                                                   | Tradeoff                                                                                                                                                                                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DB`                                   | You only need `selectSync`, `insert`, `upsert`, `deleteRows`, and transactions.            | Lowest overhead. No subscriptions, reactive selector cache, revisions, or lifecycle hooks.                                                                                                                                                   |
| `SubscribableDB` + sync driver         | Your reactive app can load its working state into memory.                                  | Best interactive path: selectors and actions can stay synchronous with `useSyncSelector`, `useSyncDispatch`, `selectSync`, and `syncDispatch`.                                                                                               |
| `SubscribableDB` + async driver        | Your reactive app should keep memory low and read directly from IndexedDB or async SQLite. | Uses async selectors/actions. Simpler than `HybridDB`, but every read follows the async driver path.                                                                                                                                         |
| `SubscribableDB` + `HybridDB`          | Local-first browser apps that want persistent storage plus fast reads for hot data.        | Uses async APIs, but reads check the in-memory cache first. Missing index ranges fall through to the primary store, then get cached for next time. Writes update the cache first for immediate UI response, then flush to the primary store. |
| `SubscribableDB` + `PreloadedHybridDB` | Index keys fit in memory, but retaining every entity row would be too expensive.           | `loadTables` eagerly reads all tables once to build ID-only indexes. Scans never need persistent index work, but the first access to an entity row is asynchronous. Writes publish in-memory changes first, then persist in order.           |

## `DB`

`DB` is the core runtime. You construct it with a driver and optional settings,
then load your tables.

```ts
import { DB, execSync, hyperDBTraceStore } from "@will-be-done/hyperdb";
import { BptreeInmemDriver } from "@will-be-done/hyperdb/drivers/inmemory";

const baseDb = new DB(new BptreeInmemDriver(), {
  runtimeRowsValidation: process.env.NODE_ENV === "development",
  freezeArgs: process.env.NODE_ENV === "development",
  freezeRows: process.env.NODE_ENV === "development",
  tracer: hyperDBTraceStore,
});

execSync(baseDb.loadTables([tasksTable]));
```

If `tx.commit()` throws, the transaction did not commit. Call `tx.rollback()`
and run the work again in a new transaction. Actions do this cleanup for you.
Calling `commit()` again never reports success for a commit that did not
happen, but whether it can succeed depends on the driver.

### Options

| Option                  | Default        | Description                                                                                                  |
| ----------------------- | -------------- | ------------------------------------------------------------------------------------------------------------ |
| `runtimeRowsValidation` | `false`        | Validate full records against their table validators on writes and on reads from the driver                  |
| `freezeArgs`            | `false`        | Deep-freeze selector args used by cached selectors/runs                                                      |
| `freezeRows`            | `false`        | Deep-freeze rows after write normalization                                                                   |
| `register`              | `true`         | Automatically register the DB with the runtime registry for tracing/devtools discovery                       |
| `traits`                | `[]`           | Initial [metadata traits](#traits) attached to the DB                                                        |
| `tracer`                | global default | Per-DB tracer: an instance, `"default"`, or `"disabled"` (see [Devtools & Tracing](/integrations/devtools/)) |
| `dbName`                | none           | A name used by tracing/devtools to label this database                                                       |

`runtimeRowsValidation` is useful in development because it catches schema
mismatches at the boundary instead of letting bad data into storage.
`freezeArgs` / `freezeRows` help surface accidental mutation of cached data.

## `SubscribableDB`

`SubscribableDB` wraps a runtime such as `DB` or `HybridDB` and adds the pieces
reactivity uses: revisions, subscriptions, and lifecycle hooks. Wrap your app
runtime in it for any UI that renders from the data.

```ts
import { DB, SubscribableDB, execSync } from "@will-be-done/hyperdb";
import { BptreeInmemDriver } from "@will-be-done/hyperdb/drivers/inmemory";

const db = new SubscribableDB(new DB(new BptreeInmemDriver()));
execSync(db.loadTables([tasksTable]));
```

### Subscriptions and revisions

Every committed transaction increments a revision and notifies subscribers with
the operations it performed:

```ts
db.getRevision(); // current revision number

const unsub = db.subscribe((ops, traits, revision) => {
  // ops describe the committed insert/upsert/delete operations
});
```

All subscribers share one frozen `ops` array per commit, so copy it before
changing it.

This is the mechanism the [selector cache](/database/reading-data/) uses.

### Lifecycle hooks

You can run extra commands from lifecycle hooks. Mutation hooks run inside the
same transaction as the change that triggered them. Scan hooks run after a
successful index scan, and if that scan is inside a transaction, commands yielded
by the hook use that same transaction.

```ts
const off = db.afterChange(function* (db, table, traits, ops) {
  // runs for every insert/upsert/delete, within the committing transaction
});

db.afterInsert(function* (db, table, traits, ops) {
  /* InsertOp[] */
});
db.afterUpsert(function* (db, table, traits, ops) {
  /* UpsertOp[] */
});
db.afterDelete(function* (db, table, traits, ops) {
  /* DeleteOp[] */
});

db.afterScan(function* (db, table, indexName, clauses, selectOptions, results) {
  // runs after a successful intervalScan/selectFrom scan
});
```

`InsertOp` / `UpsertOp` / `DeleteOp` carry the affected rows (upserts and deletes
include the previous value), so a hook has everything it needs to derive a diff.
`afterScan` receives the table, index name, where clauses, select options, and
the returned rows.

Because mutation hooks run within the transaction, anything they write commits
atomically with the change that triggered them, and a throw rolls the whole
thing back. An `afterScan` throw fails the scan that triggered it.

### Undo and redo

Attach `undoMiddleware(db, { tables: [...] })` from
`@will-be-done/hyperdb/undo` to record committed transactions for selected domain
tables. Trait views share the recording scope. Replay runs in a new transaction,
notifies subscribers, and executes mutation hooks normally. Leave derived tables
out of history and use `isUndoReplay(traits)` in hooks that would otherwise
repeat recorded domain changes. See [Undo & Redo](/integrations/undo/).

## `HybridDB`

`HybridDB` combines a primary store with an in-memory B-tree cache. In a browser
app, the primary store is usually IndexedDB or async SQLite. Reads use the cache
when an index range is already covered, and fall through to the primary store on
cache misses. Writes update the cache first for an immediate UI response, then
flush to the primary store in order.

Use `HybridDB` when you want persistent local state without loading the whole
dataset into memory on startup. If your whole app state can be loaded eagerly,
a plain `SubscribableDB(new DB(new BptreeInmemDriver()))` keeps reads and writes
synchronous and avoids cache-miss promises.

```ts
import { DB, HybridDB, SubscribableDB, execAsync } from "@will-be-done/hyperdb";
import { openIndexedDBDriver } from "@will-be-done/hyperdb/drivers/idb";
import { BptreeInmemDriver } from "@will-be-done/hyperdb/drivers/inmemory";

const primary = new DB(await openIndexedDBDriver("my-app"), {
  runtimeRowsValidation: process.env.NODE_ENV === "development",
  freezeArgs: process.env.NODE_ENV === "development",
  freezeRows: process.env.NODE_ENV === "development",
});
const cache = new DB(new BptreeInmemDriver());

const hybrid = new HybridDB(primary, cache);
const db = new SubscribableDB(hybrid);

await execAsync(db.loadTables([tasksTable, projectsTable]));
await execAsync(
  db.preloadTables([
    { table: tasksTable, scanIndex: "byIds" },
    { table: projectsTable, scanIndex: "byIds" },
  ]),
);
```

The trade-off is async reads. A selector may miss memory and read from the
primary store, so use `selectAsync`, `asyncDispatch`, `useAsyncSelector`, and
`useAsyncDispatch` with a hybrid runtime. Once a working set is cached, repeated
reads are served from the in-memory tier.

### Read Path

On read, `HybridDB` checks the in-memory cache first. If only part of the
requested index range is cached, it reads cached rows from memory, loads the
uncovered portions from the primary store, merges the rows in index order, and
records the newly loaded ranges as cached for later reads. Empty misses are
cached too.

Limited B-tree reads cache the covered prefix or suffix when the runtime can
prove the returned rows are enough to answer the same limited query from memory.
Rows loaded by any primary-store scan also mark their exact `uniqhash` values as
cached, because those values are driver-enforced unique. That means a later
exact lookup on `byId` or another `uniqhash` index can hit memory even if the
row was first loaded through a different index.

A cache miss reads the primary store without HybridDB's lock, so writes never
wait for it. Its rows enter the cache only if no commit, refresh, preload, or
other miss changed any of those rows in the cache during the read, and no
write transaction holds the lock at that moment. Otherwise they answer the read and
stay out of the cache, and the next read of that range goes to the primary
store again. Selector stores rerun a selector when a commit lands during its
run, so it then sees the write. While `loadTables` runs, misses wait for it.

With an IndexedDB primary, no readonly IndexedDB transaction is opened until a
selector actually misses the cache. If the primary store is read, readonly
transaction reuse stays scoped to that selector run, so concurrent selector runs
do not share one IndexedDB transaction.

### Preloading

Use `preloadTables` when you know a whole table should be resident from startup
or before a workflow begins. `scanIndex` must be a B-tree index that can scan the
whole table, commonly an explicit `.index("byIds", ["id"])`; the built-in
`byId` index is a `uniqhash` index for exact id lookups, not full-table scans.

After a table preload finishes, HybridDB marks that table's index ranges as
cached, so later selectors over other indexes can read from memory.
`preloadTables` is part of the `HyperDB` contract and is safe to call through
wrappers such as `SubscribableDB`; DBs that do not have a preload layer
implement it as a no-op.

A preload holds the runtime's lock, so writes and reads that need storage wait
until it finishes; reads of ranges already cached do not. To preload in the background while the app is in use, set `pageSize`
on a spec:

```ts
await execAsync(
  db.preloadTables([{ table: tasksTable, scanIndex: "byIds", pageSize: 500 }]),
);
```

The table then loads that many rows at a time, and queued reads and writes run
between pages. Rows already loaded serve exact `byId` and other `uniqhash`
lookups from memory right away; range reads on the table's indexes go to the
primary store until its last page is in. The scan index of a paged preload must
end with the `id` column so every row has a distinct position.

### Write Path

Writes outside a transaction go to both tiers in the same operation. Readwrite
transactions are optimistic: writes apply to the in-memory cache transaction
first, commit the cache, publish subscribers, and then flush the final row
changes to the primary store in a queued background transaction. Persistent
flushes are serialized so the primary sees committed cache transactions in
order.

Both hybrid runtimes allow at most 100 unsettled persistence batches. If the
queue is full, the transaction rejects before publishing cache changes. Await
`execAsync(db.waitForPersistence())` and retry in a new transaction to resume
writes. A rejected HybridDB commit finishes that transaction: later commits
throw, while `rollback()` remains safe for cleanup.
Empty transactions do not consume queue capacity.
HybridDB snapshots inserted and upserted transaction rows when the write runs,
so later caller mutations do not alter cached or persisted values. A transaction
can delete a row and reuse its unique index value in another row.

`waitForPersistence()` waits for all transactions committed before the call to
reach the primary store. `SubscribableDB` forwards this method to its runtime.
A runtime without background persistence needs no extra wait.

The flush uses `upsert` for inserted and updated rows, so repeated persistence
attempts can safely write the latest row value. If a background flush fails,
HybridDB retries it with bounded backoff before giving up. While it is
unresolved, scans and root operations that need that batch continue to wait on
the queued flush.

If the retry limit is reached, the cache and primary store can no longer be
trusted to agree, so HybridDB enters a permanent **crashed** state. Every
subsequent read, write, or transaction, including cache-only reads, throws
`HybridDBCrashedError` (code `HYBRID_DB_CRASHED`) with the persistence error as
its `cause`. Check `hybrid.isCrashed` to detect this; recover by closing it,
constructing a fresh `HybridDB`, and reloading tables, or by reloading the
browser.

### Pending Flushes

While a persistent flush is pending, cached scan intervals still read from the
in-memory cache immediately. Those cached reads see the committed cache state,
including rows changed by the write that is still flushing to the primary store.

If a scan will read from the primary store, HybridDB checks pending writes for
that table against only the uncovered portion that the primary will read. For
each pending write, the **old** row is the row before the mutation, when HybridDB
knew it from cache. The **new** row is the row after the mutation; deletes have
no new row. If the old row is known and neither the old nor new row belongs to
the primary-read interval, the scan can read the primary store immediately. If
the row may affect that interval, or the old row is unknown, HybridDB waits for
the flush first so the primary scan cannot return stale results.

Exact unique lookups are the exception to broad equality waits. After a cache
transaction commits, HybridDB marks exact `uniqhash` intervals as covered for
the known old and new values. The built-in `byId` lookup is covered by id even
when a delete did not know the old row. That lets exact unique reads return from
memory while broader uncached scans still wait when a pending write could affect
their interval.

### Uncached Tables

Some tables are too large to keep in memory and are read through narrow,
bounded queries anyway, such as a full-text token index. List them in
`uncachedTables` to keep their rows out of the cache entirely:

```ts
const hybrid = new HybridDB(primary, cache, {
  uncachedTables: [searchTokensTable],
});
```

Reads of an uncached table always go to the primary store, after waiting for
any pending flush that could affect them. Writes still belong to their
transaction: inside it, reads see the transaction's own writes, and on commit
the rows reach the primary store in the same persistence batch as the rest of
the transaction. Nothing from these tables stays in memory once a transaction
ends, and a selector that reads one is not primed into the cache by
`preloadSelectorAsync`. `preloadTables` rejects uncached tables.

The trade-off is that every read of an uncached table costs a primary-store
query, so keep those reads bounded.

### Known IDs and refreshing rows

A table loaded on demand still answers ID lookups from memory once its stored
IDs are known. `preloadIds` reads only the IDs, not the rows; afterwards a
`byId` lookup of an ID outside that set returns nothing without a
primary-store query, and a lookup of a known ID loads that row once:

```ts
await execAsync(db.preloadIds([changesTable]));
```

The set reflects the primary store when it was read. Rows another writer adds
later are not in it until something loads them.

`preloadIndexKeys` does the same for ranges of btree indexes. It reads the
table once and keeps only the keys of the listed indexes. A scan over a range
that none of those keys falls in is served from memory, with the rows this
runtime wrote since; a range that holds keys loads from the primary store as
usual, once. This suits a table that most rows of another table have nothing
in, such as the comments of an item:

```ts
await execAsync(
  db.preloadIndexKeys([{ table: commentsTable, indexes: ["byItemId"] }]),
);
```

Like the ID set, the keys reflect the primary store when they were read. A
range without keys never reads the primary store, so a row another writer adds
there stays unseen until `refresh` loads it. Uncached and schemaless tables, and hash indexes, are rejected.

When another writer sharing the primary store, such as another browser tab,
changes rows this runtime has cached, `refresh` rereads them by ID and replaces
the cached copies. It reads every listed table in one readonly transaction
where the driver supports one (IndexedDB does, SQLite does not), so rows of
different tables come from the same snapshot. Without one, a write between
the reads can return rows from different states. Rows whose own writes are still persisting keep their cached value.
On a `SubscribableDB` it notifies subscribers of what changed and returns the
operations; hooks do not run, because the writer of the stored rows ran them:

```ts
const ops = await execAsync(
  db.refresh([
    { table: tasksTable, ids: [taskId] },
    { table: changesTable, ids: [`tasks:${taskId}`] },
  ]),
);
```

## `PreloadedHybridDB`

`PreloadedHybridDB` is the middle ground between range-cached `HybridDB` and a
fully resident `BptreeInmemDriver`. On `loadTables`, it preloads every declared
index on every loaded table. Each B-tree or hash leaf stores only the entity ID;
the startup rows used to build those keys are then released.

```ts
import {
  DB,
  PreloadedHybridDB,
  SubscribableDB,
  externalStorageMergeTrait,
  execAsync,
} from "@will-be-done/hyperdb";
import { openIndexedDBDriver } from "@will-be-done/hyperdb/drivers/idb";

const primary = new DB(await openIndexedDBDriver("my-app"));
const db = new SubscribableDB(
  new PreloadedHybridDB(primary, { preloadConcurrency: "whole" }),
);

// Automatically preloads all indexes on both tables, including byId.
await execAsync(db.loadTables([tasksTable, projectsTable]));
```

`loadTables` is incremental. A later call keeps previously loaded tables and
adds or refreshes only the table definitions passed to that call.

Tables supplied to one `loadTables` call preload concurrently by default. Set
`preloadConcurrency` to a positive integer to bound active whole-table reads;
`1` is sequential, while `"whole"` starts every supplied table and is the
default. Scheduling is driver-agnostic: IndexedDB can overlap readonly cursor
transactions, while a SQLite driver may serialize access to its connection.
Each completed scan immediately builds ID-only indexes so its decoded rows can
be released, but higher concurrency can still increase peak startup memory.

A scan first reads its bounds from the in-memory ID-only index. This includes
non-ID `uniqhash` indexes, which are preloaded as unique value-to-ID pointers.
The built-in `byId` `uniqhash` is the canonical entity store: it begins with
unresolved ID entries, loads missing rows from the primary in batches, and
replaces those entries with hydrated rows. The result is returned in the order
produced by the scanned index. Repeating the scan—or reaching the same entities
through another index—reuses the hydrated `byId` entries.

An exact `byId` miss checks the primary before returning no row. This lets an
independently connected runtime, such as another browser tab, add a row after
the preload snapshot; discovering that row also adds its secondary index
pointers locally.

When merging a changeset that another runtime has already committed to the same
primary storage, add `externalStorageMergeTrait` alongside the trait that
suppresses local change tracking:

```ts
await asyncDispatch(
  db.withTraits({ type: "skip-sync" }, externalStorageMergeTrait),
  mergeChanges(args),
);
```

In this mode the merge compares against the preloaded snapshot. A row absent
from that snapshot follows the normal insert path, while persistence uses an
idempotent upsert because the external writer may already have stored it. The
committed insert/upsert/delete operations therefore update every preloaded
index and notify `SubscribableDB` subscribers normally. Use this trait only for
already-persisted external changesets; ordinary inserts retain duplicate-ID
checking both in memory and when applied to storage. A concurrent duplicate in
storage causes background persistence to fail and follows the retry and crash
behavior below. Further writes to the inserted row within the transaction
preserve this duplicate check.

`preloadTables` is unnecessary in this mode because `loadTables` always covers
all indexes, and tables do not need an extra B-tree full-scan index. Inserts,
upserts, and deletes update the transaction's ID-only indexes and hydrated rows
first. Commit publishes these changes atomically, then queues one persistent
transaction containing the final row values. Cached operations need no primary
transaction. A read that needs hydration opens a readonly primary transaction
and waits for pending writes before reading storage.

`PreloadedHybridDB` shares `HybridDB`'s ordered persistence queue, retries, and
permanent crash behavior. Await `execAsync(db.waitForPersistence())` before
broadcasting a change to another process or acknowledging a sync revision.
The wait covers transactions committed before the call, including through a
`SubscribableDB` wrapper. Memory notifications alone do not prove durability.

Use this runtime when index keys are substantially smaller than complete rows
and startup can afford one bulk read of each table. Use regular `HybridDB` when
startup should touch only queried ranges, or a plain in-memory driver when all
rows comfortably fit in memory and reads must remain synchronous.

## Closing a runtime

Every built-in runtime has a `close()` command. Close a database when it is no
longer needed, such as at the end of a test, on logout, or when a server tenant
is evicted:

```ts
await execAsync(db.close()); // or execSync(db.close()) for sync runtimes
```

`close()` is idempotent and does the following:

- `HybridDB` and `PreloadedHybridDB` immediately refuse new transactions with
  `DB_CLOSED`, then wait until every transaction already accepted has reached
  background persistence and every flush has settled. A crashed runtime still
  closes without rethrowing the crash. `PreloadedHybridDB` then releases its
  preloaded rows and indexes.
- `HybridDB` also waits for direct inserts, upserts, and deletes that have
  started updating the primary and cache. It rejects writes still queued
  behind a transaction and does not wait for open, uncommitted transactions.
- The runtime then closes its wrapped databases and releases driver resources.
  `IdbDriver` closes its IndexedDB connection; the in-memory driver drops its
  data. SQLite handles you passed to `SqlDriver` or `AsyncSqlDriver` stay open,
  because you own them.
- `SubscribableDB` refuses new operations and removes its subscribers and
  mutation hooks even if the wrapped database fails to close. Resource cleanup
  can still be retried.
- The `DB` is removed from devtools discovery.

Afterwards every read, write, or transaction throws a `HyperDBError` with code
`DB_CLOSED`, including cached selector reads. `db.isClosed` reports whether a
runtime has started closing. Concurrent `close()` calls share one close and
settle together. If a driver fails to close, `close()` rejects for every caller
and can be called again.
Once hybrid shutdown starts, it continues even if the calling generator is
abandoned; another caller waits for the same shutdown to finish.

## Executing commands

Selectors and actions are generators. The dispatch and select helpers run them
for you, but you can also drive a generator directly:

| Helper                                 | Use                                             |
| -------------------------------------- | ----------------------------------------------- |
| `syncDispatch(db, action(args))`       | Run an action in a transaction (sync drivers)   |
| `asyncDispatch(db, action(args))`      | Run an action in a transaction (async drivers)  |
| `dispatchMaybeAsync(db, action(args))` | Run an action; sync result unless a step waited |
| `selectSync(db, { selector, args })`   | Run a selector once (sync drivers)              |
| `selectAsync(db, { selector, args })`  | Run a selector once (async drivers)             |
| `execSync(generator)`                  | Drive a raw DB-command generator (sync)         |
| `execAsync(generator)`                 | Drive a raw DB-command generator (async)        |

`execSync` throws if the generator yields an async command, which is how the
sync/async split is enforced. The run fails even if the handler catches that
error: `syncDispatch` does not commit, and the sync selector cache does not keep
a fallback value. Async drivers must go through `execAsync` /
`asyncDispatch` / `selectAsync`. Use the async helpers with `HybridDB` too,
because reads can miss the in-memory cache and fall through to the primary
store.

## Traits

Traits are arbitrary metadata you attach to a DB or a transaction; they flow
through to hooks and the tracer. Derive a DB view that carries extra traits with
`withTraits`, and read the current set inside an action with `getCurrentTraits`.

```ts
import { getCurrentTraits } from "@will-be-done/hyperdb";

const scopedDb = db.withTraits({ type: "myFeature.source", value: "import" });

const whoami = action({
  name: "whoami",
  args: {},
  handler: function* () {
    const traits = yield* getCurrentTraits();
    return traits;
  },
});
```

A typical use is tagging writes with their origin (e.g. "local edit" vs. "applied
from sync") so an `afterChange` hook can decide whether to record them.

`getCurrentTraits()`, mutation hooks, and `subscribe` callbacks receive only
the traits you and plugins attached, such as undo's replay and skip traits.
HyperDB's own tracing context is not included, so code can compare or count
traits safely. A hook that needs the active trace can call
`getTraceContextForDB(db)` from `@will-be-done/hyperdb/tracing` on the DB it
receives.
