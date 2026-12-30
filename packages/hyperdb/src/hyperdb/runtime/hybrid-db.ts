import type { DBCmd } from "../commands/async";
import { unwrap } from "../commands/async";
import type {
  HyperDB,
  HyperDBTx,
  HybridIndexKeysSpecInput,
  HybridPreloadTableSpecInput,
  HybridRefreshRead,
  ValidateHybridIndexKeysSpecs,
  ValidateHybridPreloadTableSpecs,
} from "../core/contracts";
import type { Op } from "./ops";
import {
  type Row,
  type SelectOptions,
  type Value,
  type Trait,
  type WhereClause,
} from "../core/primitives";
import {
  getCurrentSelectEventForDB,
  getDriverTraceContextForDB,
  type HyperDBTracerOption,
  withDriverTraceContextTrait,
} from "../core/tracer";
import type { DBTransactionMode } from "../core/driver";
import { DEFAULT_CODEC_OPTIONS, type CodecOptions } from "../storage/codec";
import type {
  ExtractIndexes,
  ExtractSchema,
  ExtractSchemaInput,
  TableDefinition,
} from "../schema/table";
import AwaitLock from "../utils/await-lock";
import type { SelectCommandEvent } from "../core/tracer";
import { refVar, type RefVar } from "../utils";
import { cloneDeep, isDeepEqual } from "../utils/toolkit";
import { deepFreeze } from "../deep-freeze";
import {
  createHybridIntervalCache,
  forgetExactUniqhashCoverageForRows,
  cachedIntervalScan,
  hybridIntervalScan,
  markIdsCached,
  setKnownIds,
  setKnownIndexKeys,
  intervalFromClauses,
  mergeCoverage,
  mergeExactUniqhashCoverage,
  mergeExactUniqhashCoverageForRows,
  mergeCoverageMaps,
  rowMatchesIntervalTarget,
  type HybridIntervalCache,
  type HybridPersistentScanDebugInfo,
  type IntervalTarget,
  type NormalizedInterval,
} from "./hybrid-db-intervals";
import {
  coalescePersistenceWrites,
  HybridPersistenceQueue,
  type HybridPendingWrite,
  type HybridPersistenceFailure,
} from "./hybrid-persistence";
import { indexKeysOf } from "./preloaded-hybrid-db-indexes";
import { HyperDBError } from "../core/errors";
export { HybridDBCrashedError } from "./hybrid-persistence";

type HybridDBState = {
  cachedIntervals: HybridIntervalCache;
  // loadTables resets the cache and its coverage in separate steps; reads in
  // between must not trust either.
  loadingTables: number;
  lock: AwaitLock;
  persistence: HybridPersistenceQueue;
  uncachedTableNames: ReadonlySet<string>;
  // Cache misses reading the primary without the lock.
  missReads: Set<HybridMissRead>;
};

// A miss's rows are what the primary held when it read them. A fill upserts
// them by ID, so once the cache changed one of those rows, they answer the read
// but must not enter the cache. Rows that entered or left the range under other
// IDs are already in the cache as they are now.
type HybridMissRead = {
  tableName: string;
  changedIds: Set<string>;
  stale: boolean;
};

type HybridDBTxState = {
  cachedIntervals: HybridIntervalCache;
  pendingWrites: HybridPendingWrite[];
  pendingIdsByTable: Map<TableDefinition, Set<string>>;
  // Rows of uncached tables this transaction put in its cache transaction.
  uncachedRowIds: Map<TableDefinition, Set<string>>;
  // Rows its scans loaded from the primary, published to the cache on commit.
  loadedRowIds: Map<string, Set<string>>;
  committed: RefVar<boolean>;
  rollbacked: RefVar<boolean>;
  txCounter: RefVar<number>;
  releaseLock: () => void;
};

type HybridReadonlyTxState = {
  primaryTx?: HyperDBTx;
  // Concurrent scans of one transaction open a single primary transaction.
  primaryTxLock: AwaitLock;
  rollbacked: RefVar<boolean>;
  txCounter: RefVar<number>;
};

export type HybridDBPendingPersistenceWaitReason = {
  batchId: number;
  tableName: string;
  rowId: string;
  oldValueKnown: boolean;
  oldValueMatches: boolean;
  newValueMatches: boolean;
};

export type HybridDBPendingPersistenceWaitDebugEvent = {
  type: "pending-persistence-wait";
  tableName: string;
  indexName: string;
  clauses: WhereClause[];
  selectOptions?: SelectOptions;
  reasons: HybridDBPendingPersistenceWaitReason[];
};

export type HybridDBPersistentScanDebugEvent = {
  type: "persistent-scan";
  scope: "root" | "readonly-tx" | "readwrite-tx";
  tableName: string;
  indexName: string;
  clauses: WhereClause[];
  selectOptions?: SelectOptions;
  targetKey: string;
  indexCols: string[];
  targetIntervals: NormalizedInterval[];
  cachedIntervals: NormalizedInterval[];
  uncoveredIntervals: NormalizedInterval[];
  limitedCacheProbe?: HybridPersistentScanDebugInfo["limitedCacheProbe"];
};

export type HybridDBPersistenceFailureDebugEvent = {
  type: "persistence-failure";
  batchId: number;
  writeCount: number;
  error: unknown;
  attempt: number;
  maxAttempts: number;
  retryDelayMs?: number;
  willRetry: boolean;
};

export type HybridDBDebugEvent =
  | HybridDBPendingPersistenceWaitDebugEvent
  | HybridDBPersistentScanDebugEvent
  | HybridDBPersistenceFailureDebugEvent;

const createHybridDBState = (
  uncachedTables: readonly TableDefinition[] = [],
): HybridDBState => ({
  cachedIntervals: createHybridIntervalCache(),
  loadingTables: 0,
  lock: new AwaitLock(),
  persistence: new HybridPersistenceQueue(),
  uncachedTableNames: new Set(uncachedTables.map((table) => table.tableName)),
  missReads: new Set(),
});

const createHybridDBTxState = (releaseLock: () => void): HybridDBTxState => ({
  cachedIntervals: createHybridIntervalCache(),
  pendingWrites: [],
  pendingIdsByTable: new Map(),
  uncachedRowIds: new Map(),
  loadedRowIds: new Map(),
  committed: refVar(false),
  rollbacked: refVar(false),
  txCounter: refVar(1),
  releaseLock,
});

const createHybridReadonlyTxState = (): HybridReadonlyTxState => ({
  primaryTxLock: new AwaitLock(),
  rollbacked: refVar(false),
  txCounter: refVar(1),
});

export type HybridDBOptions = {
  traits?: Trait[];
  debug?: boolean | ((event: HybridDBDebugEvent) => void);
  /**
   * Tables kept only in the primary. Their rows never enter the cache: reads
   * always go to the primary, and writes reach it with the rest of their
   * transaction's persistence batch.
   */
  uncachedTables?: readonly TableDefinition[];
};

function* acquireHybridLock(
  state: HybridDBState,
): Generator<DBCmd, () => void> {
  if (!state.lock.tryAcquire()) {
    yield* unwrap(state.lock.acquireAsync());
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.lock.release();
  };
}

// Writes publish to the cache atomically on commit and widen coverage only
// after their rows are in it, so a scan the cache covers reads committed state
// without the lock. Only scans that read the primary take it.
function* scanCachedWithoutLock<TTable extends TableDefinition>(
  state: HybridDBState,
  cache: HyperDB,
  selectEvent: SelectCommandEvent | undefined,
  table: TTable,
  indexName: keyof ExtractIndexes<TTable>,
  clauses: WhereClause[],
  selectOptions: SelectOptions | undefined,
): Generator<DBCmd, ExtractSchema<TTable>[] | undefined> {
  if (
    state.loadingTables > 0 ||
    state.uncachedTableNames.has(table.tableName)
  ) {
    return undefined;
  }
  return yield* cachedIntervalScan(
    cache,
    state.cachedIntervals,
    selectEvent,
    table,
    indexName,
    clauses,
    selectOptions,
  );
}

function* withHybridLock<T>(
  state: HybridDBState,
  run: () => Generator<DBCmd, T>,
): Generator<DBCmd, T> {
  const release = yield* acquireHybridLock(state);
  try {
    return yield* run();
  } finally {
    release();
  }
}

// Records cache changes to rows of a table for the misses reading it. Without
// IDs, every row may have changed; without a table, every table.
function markMissReadsChanged(
  state: HybridDBState,
  tableName?: string,
  ids?: Iterable<string>,
): void {
  if (state.missReads.size === 0) return;
  const changed = ids && [...ids];
  for (const read of state.missReads) {
    if (tableName !== undefined && read.tableName !== tableName) continue;
    if (!changed) read.stale = true;
    else for (const id of changed) read.changedIds.add(id);
  }
}

// Register only after acquiring the lock: shutdown must wait for writes that
// started, but must not wait for an open transaction holding the lock.
function* withHybridRootWrite(
  state: HybridDBState,
  table: TableDefinition,
  ids: Iterable<string>,
  run: () => Generator<DBCmd, void>,
): Generator<DBCmd, void> {
  yield* withHybridLock(state, function* () {
    state.persistence.throwIfCrashed();
    const release = state.persistence.acceptCommit();
    try {
      yield* run();
    } finally {
      markMissReadsChanged(state, table.tableName, ids);
      release();
    }
  });
}

function pendingWriteMatchReason(
  write: HybridPendingWrite,
  batchId: number,
  table: TableDefinition,
  target: IntervalTarget,
): HybridDBPendingPersistenceWaitReason | undefined {
  if (write.table.tableName !== table.tableName) return undefined;
  const oldValueMatches =
    write.oldValue !== undefined &&
    rowMatchesIntervalTarget(write.oldValue, target);
  const newValueMatches =
    write.newValue !== undefined &&
    rowMatchesIntervalTarget(write.newValue, target);
  if (write.oldValueKnown && !oldValueMatches && !newValueMatches) {
    return undefined;
  }

  return {
    batchId,
    tableName: table.tableName,
    rowId: write.id,
    oldValueKnown: write.oldValueKnown,
    oldValueMatches,
    newValueMatches,
  };
}

function pendingWritesMatchTarget(
  writes: Iterable<HybridPendingWrite>,
  table: TableDefinition,
  target: IntervalTarget,
): boolean {
  for (const write of writes) {
    if (pendingWriteMatchReason(write, 0, table, target)) return true;
  }
  return false;
}

const coverageTableName = (key: string) => key.slice(0, key.lastIndexOf(":"));

function dropUncachedCoverage(
  cachedIntervals: HybridIntervalCache,
  tableNames: ReadonlySet<string>,
): void {
  if (tableNames.size === 0) return;
  for (const coverage of [cachedIntervals, cachedIntervals.exactKeys]) {
    for (const key of [...coverage.keys()]) {
      if (tableNames.has(coverageTableName(key))) coverage.delete(key);
    }
  }
}

function mergeExactUniqhashWriteCoverage(
  cachedIntervals: HybridIntervalCache,
  writes: HybridPendingWrite[],
): void {
  for (const write of coalescePersistenceWrites(writes)) {
    for (const [indexName, indexConfig] of Object.entries(
      write.table.indexes,
    )) {
      if (
        indexConfig.type === "uniqhash" &&
        indexConfig.cols.length === 1 &&
        indexConfig.cols[0] === "id"
      ) {
        mergeExactUniqhashCoverage(
          cachedIntervals,
          `${write.table.tableName}:${indexName}`,
          write.id,
        );
      }
    }

    const rows: Row[] = [];
    if (write.newValue) {
      rows.push(write.newValue);
    }
    if (write.oldValueKnown && write.oldValue) {
      rows.push(write.oldValue);
    }
    mergeExactUniqhashCoverageForRows(cachedIntervals, write.table, rows);
  }
}

function preloadScanCols(spec: HybridPreloadTableSpecInput): string[] {
  const { table } = spec;
  const scanIndex = String(spec.scanIndex);
  const scanIndexConfig = table.indexes[scanIndex];
  if (!scanIndexConfig) {
    throw new HyperDBError(
      "INDEX_NOT_FOUND",
      `Index not found: ${scanIndex} for table: ${table.tableName}`,
    );
  }
  if (scanIndexConfig.type !== "btree") {
    throw new Error(
      `HybridDB preload scan index must be a btree index: ${scanIndex} for table: ${table.tableName}`,
    );
  }
  if (spec.pageSize !== undefined && !(spec.pageSize >= 1)) {
    throw new Error(
      `HybridDB preload pageSize must be at least 1 for table: ${table.tableName}`,
    );
  }
  return scanIndexConfig.cols.map(String);
}

function markPreloadCoverage(
  cachedIntervals: HybridIntervalCache,
  spec: HybridPreloadTableSpecInput,
): void {
  for (const indexName of spec.coverageIndexes ??
    Object.keys(spec.table.indexes)) {
    const target = intervalFromClauses(spec.table, String(indexName), [{}]);
    mergeCoverage(cachedIntervals, target.key, target.intervals);
  }
}

// Keys after `row` whose first `depth` columns equal its own. Going from the
// deepest depth to 0 visits every later key in index order, one range each,
// so a driver can apply a limit to every read.
function clauseAfterKey(cols: string[], row: Row, depth: number): WhereClause {
  return {
    eq: cols.slice(0, depth).map((col) => ({ col, val: row[col] as Value })),
    gt: [{ col: cols[depth]!, val: row[cols[depth]!] as Value }],
  };
}

const refreshBatchSize = 500;

function* readRowsById(
  db: HyperDB | HyperDBTx,
  table: TableDefinition,
  ids: readonly string[],
): Generator<DBCmd, Row[]> {
  const rows: Row[] = [];
  for (let i = 0; i < ids.length; i += refreshBatchSize) {
    rows.push(
      ...((yield* db.intervalScan(
        table,
        table.idIndexName,
        ids
          .slice(i, i + refreshBatchSize)
          .map((id) => ({ eq: [{ col: "id", val: id }] })),
      )) as Row[]),
    );
  }
  return rows;
}

function pendingRowIds(
  persistence: HybridPersistenceQueue,
  table: TableDefinition,
): Set<string> {
  const ids = new Set<string>();
  for (const batch of persistence.pending) {
    for (const write of batch.writes) {
      if (write.table.tableName === table.tableName) ids.add(write.id);
    }
  }
  return ids;
}

export class HybridDB implements HyperDB {
  primary: HyperDB;
  cache: HyperDB;
  traits: Trait[] = [];
  debug: HybridDBOptions["debug"];
  state: HybridDBState;

  constructor(primary: HyperDB, cache: HyperDB, options: HybridDBOptions = {}) {
    this.primary = primary;
    this.cache = cache;
    this.traits = options.traits ?? [];
    this.debug = options.debug;
    this.state = createHybridDBState(options.uncachedTables);
  }

  isUncached(table: TableDefinition): boolean {
    return this.state.uncachedTableNames.has(table.tableName);
  }

  withTraits<TTrait extends Trait>(...traits: TTrait[]): HyperDB {
    const db = new HybridDB(this.primary, this.cache, {
      traits: [...this.traits, ...traits],
      debug: this.debug,
    });
    db.state = this.state;
    return db;
  }

  canUseReadonlyTransactionsForSelectors(): boolean {
    return this.primary.canUseReadonlyTransactionsForSelectors();
  }

  getTraits(): Trait[] {
    return [...this.traits, ...this.primary.getTraits()];
  }

  getId(): string {
    return this.primary.getId();
  }

  getDBName(): string | undefined {
    return this.primary.getDBName?.();
  }

  getTracer(): HyperDBTracerOption | undefined {
    return this.primary.getTracer?.();
  }

  getOptions(): CodecOptions {
    return this.primary.getOptions?.() ?? DEFAULT_CODEC_OPTIONS;
  }

  *loadTables(tables: TableDefinition[]): Generator<DBCmd, void> {
    this.throwIfCrashed();
    const { cache, primary, state } = this;
    yield* this.waitForPendingPersistence();
    yield* withHybridLock(this.state, function* () {
      state.loadingTables++;
      try {
        yield* primary.loadTables(tables);
        yield* cache.loadTables(tables);
        state.cachedIntervals.clear();
      } finally {
        markMissReadsChanged(state);
        state.loadingTables--;
      }
    });
  }

  *preloadTables<const TSpecs extends readonly HybridPreloadTableSpecInput[]>(
    specs: TSpecs & ValidateHybridPreloadTableSpecs<TSpecs>,
  ): Generator<DBCmd, void> {
    this.throwIfCrashed();
    const { cache, primary, state } = this;
    const traceContext = getDriverTraceContextForDB(this);

    for (const spec of specs) {
      if (this.isUncached(spec.table)) {
        throw new Error(
          `HybridDB cannot preload uncached table: ${spec.table.tableName}`,
        );
      }
      preloadScanCols(spec);
    }

    if (specs.some((spec) => spec.pageSize !== undefined)) {
      for (const spec of specs) yield* this.preloadTablePaged(spec);
      return;
    }

    yield* this.waitForPendingPersistence();
    yield* withHybridLock(state, function* () {
      for (const spec of specs) {
        const table = spec.table;
        const rows = yield* withDriverTraceContextTrait(
          primary,
          traceContext,
        ).intervalScan(table, String(spec.scanIndex), [{}]);

        if (rows.length > 0) {
          yield* withDriverTraceContextTrait(cache, traceContext).upsert(
            table,
            rows,
          );
          markMissReadsChanged(
            state,
            table.tableName,
            rows.map((row) => String(row.id)),
          );
        }

        markPreloadCoverage(state.cachedIntervals, spec);
      }
    });
  }

  private *preloadTablePaged(
    spec: HybridPreloadTableSpecInput,
  ): Generator<DBCmd, void> {
    const { cache, primary, state } = this;
    const traceContext = getDriverTraceContextForDB(this);
    const { table } = spec;
    const scanIndex = String(spec.scanIndex);
    const scanCols = preloadScanCols(spec);
    const pageSize = spec.pageSize ?? Infinity;
    if (pageSize !== Infinity && scanCols[scanCols.length - 1] !== "id") {
      throw new Error(
        `HybridDB paged preload scan index must end with the id column: ${scanIndex} for table: ${table.tableName}`,
      );
    }

    let after: Row | undefined;
    for (;;) {
      this.throwIfCrashed();
      const done = yield* withHybridLock(state, function* () {
        // The cache already holds the newest value of a row whose write has
        // not reached the primary yet. Taken before the read: a write that
        // finishes during it may or may not be in the rows read.
        const pendingIds = pendingRowIds(state.persistence, table);
        const reader = withDriverTraceContextTrait(primary, traceContext);
        const limit = (read: number) =>
          pageSize === Infinity ? undefined : { limit: pageSize - read };
        let rows: Row[];
        if (after) {
          rows = [];
          for (
            let depth = scanCols.length - 1;
            depth >= 0 && rows.length < pageSize;
            depth--
          ) {
            rows.push(
              ...((yield* reader.intervalScan(
                table,
                scanIndex,
                [clauseAfterKey(scanCols, after, depth)],
                limit(rows.length),
              )) as Row[]),
            );
          }
        } else {
          rows = (yield* reader.intervalScan(
            table,
            scanIndex,
            [{}],
            limit(0),
          )) as Row[];
        }

        const loaded =
          pendingIds.size === 0
            ? rows
            : rows.filter((row) => !pendingIds.has(String(row.id)));
        if (loaded.length > 0) {
          yield* withDriverTraceContextTrait(cache, traceContext).upsert(
            table,
            loaded,
          );
          markMissReadsChanged(
            state,
            table.tableName,
            loaded.map((row) => String(row.id)),
          );
          mergeExactUniqhashCoverageForRows(
            state.cachedIntervals,
            table,
            loaded,
          );
        }

        if (rows.length < pageSize) {
          markPreloadCoverage(state.cachedIntervals, spec);
          return true;
        }
        after = rows[rows.length - 1];
        return false;
      });
      if (done) return;

      // Let reads, writes and the UI that queued behind this page run.
      yield* unwrap(new Promise<void>((resolve) => setTimeout(resolve, 0)));
    }
  }

  *preloadIds(tables: readonly TableDefinition[]): Generator<DBCmd, void> {
    this.throwIfCrashed();
    const { primary, state } = this;
    const traceContext = getDriverTraceContextForDB(this);
    for (const table of tables) {
      if (this.isUncached(table)) {
        throw new Error(
          `HybridDB cannot preload IDs of uncached table: ${table.tableName}`,
        );
      }
    }
    const reader = withDriverTraceContextTrait(primary, traceContext);
    if (!reader.scanIds) {
      throw new Error("HybridDB primary does not support ID scans");
    }
    // This runtime's own writes cover their IDs on commit, so a write
    // still persisting while the IDs are read is answered from the cache.
    yield* withHybridLock(state, function* () {
      for (const table of tables) {
        setKnownIds(
          state.cachedIntervals,
          table,
          yield* reader.scanIds!(table),
        );
      }
    });
  }

  *preloadIndexKeys<const TSpecs extends readonly HybridIndexKeysSpecInput[]>(
    specs: TSpecs & ValidateHybridIndexKeysSpecs<TSpecs>,
  ): Generator<DBCmd, void> {
    this.throwIfCrashed();
    const { primary, state } = this;
    const traceContext = getDriverTraceContextForDB(this);
    for (const {
      table,
      indexes,
    } of specs as readonly HybridIndexKeysSpecInput[]) {
      if (this.isUncached(table)) {
        throw new Error(
          `HybridDB cannot preload index keys of uncached table: ${table.tableName}`,
        );
      }
      if (!table.schemaValidator) {
        throw new Error(
          `HybridDB cannot preload index keys of schemaless table: ${table.tableName}`,
        );
      }
      for (const indexName of indexes) {
        if (table.indexes[indexName]?.type !== "btree") {
          throw new Error(
            `HybridDB can preload keys of btree indexes only: ${table.tableName}.${String(indexName)}`,
          );
        }
      }
    }
    const reader = withDriverTraceContextTrait(primary, traceContext);
    if (!reader.scanAll) {
      throw new Error("HybridDB primary does not support table scans");
    }
    // As with preloadIds, this runtime's own writes are in the cache, so a
    // write still persisting while the keys are read is answered from there.
    const indexesByTable = new Map<TableDefinition, Set<string | number>>();
    for (const {
      table,
      indexes,
    } of specs as readonly HybridIndexKeysSpecInput[]) {
      const tableIndexes = indexesByTable.get(table) ?? new Set();
      for (const indexName of indexes) tableIndexes.add(indexName);
      indexesByTable.set(table, tableIndexes);
    }
    yield* withHybridLock(state, function* () {
      for (const [table, indexes] of indexesByTable) {
        const rows = (yield* reader.scanAll!(table)) as Row[];
        for (const indexName of indexes) {
          setKnownIndexKeys(
            state.cachedIntervals,
            table,
            String(indexName),
            indexKeysOf(table.indexes[indexName]!, rows),
          );
        }
      }
    });
  }

  *refresh(reads: readonly HybridRefreshRead[]): Generator<DBCmd, Op[]> {
    this.throwIfCrashed();
    const { cache, primary, state } = this;
    const traceContext = getDriverTraceContextForDB(this);
    const isUncached = this.isUncached.bind(this);
    return yield* withHybridLock(state, function* () {
      // The cache holds the newest value of a row whose write has not reached
      // the primary yet.
      const idsByTable = new Map<TableDefinition, Set<string>>();
      for (const { table, ids } of reads) {
        if (isUncached(table)) continue;
        const tableIds = idsByTable.get(table) ?? new Set();
        for (const id of ids) tableIds.add(id);
        idsByTable.set(table, tableIds);
      }
      const plans = [...idsByTable].flatMap(([table, ids]) => {
        const pending = pendingRowIds(state.persistence, table);
        const refreshed = [...ids].filter((id) => !pending.has(id));
        return refreshed.length === 0 ? [] : [{ table, ids: refreshed }];
      });
      if (plans.length === 0) return [];

      const reader = withDriverTraceContextTrait(primary, traceContext);
      const tx = reader.canUseReadonlyTransactionsForSelectors()
        ? yield* reader.beginTx("readonly")
        : undefined;
      const storedByPlan: Row[][] = [];
      try {
        for (const { table, ids } of plans) {
          storedByPlan.push(yield* readRowsById(tx ?? reader, table, ids));
        }
      } finally {
        if (tx) yield* tx.rollback();
      }

      const cacheDB = withDriverTraceContextTrait(cache, traceContext);
      const ops: Op[] = [];
      const changes = [];
      for (const [i, { table, ids }] of plans.entries()) {
        const stored = new Map(storedByPlan[i]!.map((row) => [row.id, row]));
        const cached = new Map(
          (yield* readRowsById(cacheDB, table, ids)).map((row) => [
            row.id,
            row,
          ]),
        );
        const upserts: Row[] = [];
        const deletes: string[] = [];
        const replaced: Row[] = [];
        for (const id of ids) {
          const storedRow = stored.get(id);
          const cachedRow = cached.get(id);
          if (storedRow && !cachedRow) {
            upserts.push(storedRow);
            ops.push({ type: "insert", table, newValue: storedRow });
          } else if (storedRow && cachedRow) {
            if (isDeepEqual(storedRow, cachedRow)) continue;
            upserts.push(storedRow);
            replaced.push(cachedRow);
            ops.push({
              type: "upsert",
              table,
              oldValue: cachedRow,
              newValue: storedRow,
            });
          } else if (cachedRow) {
            deletes.push(id);
            replaced.push(cachedRow);
            ops.push({ type: "delete", table, oldValue: cachedRow });
          }
        }
        changes.push({
          table,
          ids,
          stored,
          upserts,
          deletes,
          replaced,
        });
      }

      // One cache transaction, so a failed write leaves the cache as it was.
      // Deletes and replaced rows go first: a stored row can take a unique
      // value that a cached row still holds.
      if (changes.some((c) => c.upserts.length + c.deletes.length > 0)) {
        const cacheTx = yield* cacheDB.beginTx("readwrite");
        try {
          for (const { table, deletes, replaced } of changes) {
            const removed = [...deletes, ...replaced.map((row) => row.id)];
            if (removed.length > 0) yield* cacheTx.delete(table, removed);
          }
          for (const { table, upserts } of changes) {
            if (upserts.length > 0) {
              // Stored rows are valid write input.
              yield* cacheTx.upsert(table, upserts as never[]);
            }
          }
          yield* cacheTx.commit();
        } catch (error) {
          yield* cacheTx.rollback();
          throw error;
        }
      }

      // Confirmed absent rows count too: a miss must not bring them back.
      for (const { table, ids } of plans)
        markMissReadsChanged(state, table.tableName, ids);
      for (const { table, ids, stored, replaced } of changes) {
        forgetExactUniqhashCoverageForRows(
          state.cachedIntervals,
          table,
          replaced,
        );
        mergeExactUniqhashCoverageForRows(state.cachedIntervals, table, [
          ...stored.values(),
        ]);
        markIdsCached(state.cachedIntervals, table, ids);
      }
      return ops;
    });
  }

  *beginTx(mode: DBTransactionMode = "readwrite"): Generator<DBCmd, HyperDBTx> {
    this.throwIfCrashed();
    if (mode === "readonly") {
      return new HybridDBReadonlyTx(this);
    }

    const release = yield* acquireHybridLock(this.state);
    const cache = withDriverTraceContextTrait(
      this.cache,
      getDriverTraceContextForDB(this),
    );
    try {
      const cacheTx = yield* cache.beginTx("readwrite");
      return new HybridDBTx(this, cacheTx, release);
    } catch (error) {
      release();
      throw error;
    }
  }

  *intervalScan<
    TTable extends TableDefinition,
    K extends keyof ExtractIndexes<TTable>,
  >(
    table: TTable,
    indexName: K,
    clauses: WhereClause[],
    selectOptions?: SelectOptions,
  ): Generator<DBCmd, ExtractSchema<TTable>[]> {
    this.throwIfCrashed();
    const { cache, primary, state } = this;
    const selectEvent = getCurrentSelectEventForDB(this);
    const traceContext = getDriverTraceContextForDB(this);
    const cachedRows = yield* scanCachedWithoutLock(
      state,
      withDriverTraceContextTrait(cache, traceContext),
      selectEvent,
      table,
      indexName,
      clauses,
      selectOptions,
    );
    if (cachedRows) return cachedRows;
    return yield* this.scanMiss(
      "root",
      withDriverTraceContextTrait(primary, traceContext),
      withDriverTraceContextTrait(cache, traceContext),
      selectEvent,
      table,
      indexName,
      clauses,
      selectOptions,
    );
  }

  // Reads the primary without the lock, so writes never wait for a miss. The
  // rows enter the cache only if nothing changed the cache in their range
  // meanwhile and no write transaction holds the lock; otherwise they just
  // answer this read. While tables load, the cache can't be trusted, so the
  // miss waits for the lock as before.
  *scanMiss<
    TTable extends TableDefinition,
    K extends keyof ExtractIndexes<TTable>,
  >(
    scope: HybridDBPersistentScanDebugEvent["scope"],
    primary: HyperDB | (() => Generator<DBCmd, HyperDB>),
    cache: HyperDB,
    selectEvent: SelectCommandEvent | undefined,
    table: TTable,
    indexName: K,
    clauses: WhereClause[],
    selectOptions: SelectOptions | undefined,
  ): Generator<DBCmd, ExtractSchema<TTable>[]> {
    const { state } = this;
    const emitPersistentScanDebugEvent =
      this.emitPersistentScanDebugEvent.bind(this);
    const waitForPendingPersistenceForScan =
      this.waitForPendingPersistenceForScan.bind(this);
    const uncached = this.isUncached(table);
    const scan = (
      fillCache?: (
        rows: Row[],
        fill: () => Generator<DBCmd, void>,
      ) => Generator<DBCmd, void>,
      onRead?: () => void,
    ) =>
      hybridIntervalScan(
        primary,
        cache,
        state.cachedIntervals,
        selectEvent,
        table,
        indexName,
        clauses,
        selectOptions,
        {
          onPersistentScan: (info) => {
            emitPersistentScanDebugEvent(
              scope,
              table,
              indexName,
              clauses,
              selectOptions,
              info,
            );
          },
          beforePersistentScan: function* (target: IntervalTarget) {
            onRead?.();
            yield* waitForPendingPersistenceForScan(
              table,
              indexName,
              clauses,
              selectOptions,
              target,
            );
          },
          fillCache,
          uncached,
        },
      );

    if (state.loadingTables > 0) {
      return yield* withHybridLock(state, () => scan());
    }

    let read: HybridMissRead | undefined;
    try {
      return yield* scan(
        function* (rows, fill) {
          if (
            read!.stale ||
            state.loadingTables > 0 ||
            rows.some((row) => read!.changedIds.has(String(row.id)))
          ) {
            return;
          }
          if (!state.lock.tryAcquire()) return;
          try {
            yield* fill();
          } finally {
            state.lock.release();
          }
          // Another miss may have read these rows before they changed.
          markMissReadsChanged(
            state,
            table.tableName,
            rows.map((row) => String(row.id)),
          );
        },
        () => {
          // Registered before checking pending writes: any later change to a
          // row it reads is recorded.
          read = {
            tableName: table.tableName,
            changedIds: new Set(),
            stale: false,
          };
          state.missReads.add(read);
        },
      );
    } finally {
      if (read) state.missReads.delete(read);
    }
  }

  *insert<TTable extends TableDefinition>(
    table: TTable,
    records: ExtractSchemaInput<TTable>[],
  ): Generator<DBCmd, void> {
    this.throwIfCrashed();
    const { cache, primary } = this;
    const uncached = this.isUncached(table);
    const traceContext = getDriverTraceContextForDB(this);
    yield* this.waitForPendingPersistence();
    yield* withHybridRootWrite(
      this.state,
      table,
      records.map((record) => String(record.id)),
      function* () {
        yield* withDriverTraceContextTrait(primary, traceContext).insert(
          table,
          records,
        );
        if (uncached) return;
        yield* withDriverTraceContextTrait(cache, traceContext).insert(
          table,
          records,
        );
      },
    );
  }

  *upsert<TTable extends TableDefinition>(
    table: TTable,
    records: ExtractSchemaInput<TTable>[],
  ): Generator<DBCmd, void> {
    this.throwIfCrashed();
    const { cache, primary } = this;
    const uncached = this.isUncached(table);
    const traceContext = getDriverTraceContextForDB(this);
    yield* this.waitForPendingPersistence();
    yield* withHybridRootWrite(
      this.state,
      table,
      records.map((record) => String(record.id)),
      function* () {
        yield* withDriverTraceContextTrait(primary, traceContext).upsert(
          table,
          records,
        );
        if (uncached) return;
        yield* withDriverTraceContextTrait(cache, traceContext).upsert(
          table,
          records,
        );
      },
    );
  }

  *delete<TTable extends TableDefinition>(
    table: TTable,
    ids: string[],
  ): Generator<DBCmd, void> {
    this.throwIfCrashed();
    const { cache, primary } = this;
    const uncached = this.isUncached(table);
    const traceContext = getDriverTraceContextForDB(this);
    yield* this.waitForPendingPersistence();
    yield* withHybridRootWrite(this.state, table, ids, function* () {
      yield* withDriverTraceContextTrait(primary, traceContext).delete(
        table,
        ids,
      );
      if (uncached) return;
      yield* withDriverTraceContextTrait(cache, traceContext).delete(
        table,
        ids,
      );
    });
  }

  mergeTxCoverage(intervals: HybridIntervalCache): void {
    mergeCoverageMaps(this.state.cachedIntervals, intervals);
  }

  get isCrashed(): boolean {
    return this.state.persistence.isCrashed;
  }

  throwIfCrashed(): void {
    this.state.persistence.throwIfCrashed();
  }

  throwIfPersistenceFull(writes: HybridPendingWrite[]): void {
    this.state.persistence.throwIfFull(writes);
  }

  enqueuePersistence(
    writes: HybridPendingWrite[],
    traceContext: ReturnType<typeof getDriverTraceContextForDB>,
  ): void {
    this.state.persistence.enqueue(
      withDriverTraceContextTrait(this.primary, traceContext),
      writes,
      (batchId, failure) =>
        this.emitPersistenceFailureDebugEvent(batchId, writes, failure),
    );
  }

  *waitForPersistence(): Generator<DBCmd, void> {
    yield* this.state.persistence.waitForPersistence();
  }

  getCacheDB(): HyperDB {
    return this.cache;
  }

  acceptCommit(): () => void {
    return this.state.persistence.acceptCommit();
  }

  get isClosed(): boolean {
    const { persistence } = this.state;
    return persistence.isClosing || persistence.isClosed;
  }

  *close(): Generator<DBCmd, void> {
    // Accepted commits reach the primary before it closes.
    const { primary, cache } = this;
    yield* this.state.persistence.close(function* () {
      if (primary.close) yield* primary.close();
      if (cache.close) yield* cache.close();
    });
  }

  *waitForPendingPersistence(): Generator<DBCmd, void> {
    yield* this.waitForPersistence();
  }

  *waitForPendingPersistenceForScan(
    table: TableDefinition,
    indexName: string | number | symbol,
    clauses: WhereClause[],
    selectOptions: SelectOptions | undefined,
    target: IntervalTarget,
  ): Generator<DBCmd, void> {
    this.throwIfCrashed();
    const pending: Promise<void>[] = [];
    const reasons: HybridDBPendingPersistenceWaitReason[] = [];

    for (const batch of this.state.persistence.pending) {
      const batchReasons = batch.writes.flatMap((write) => {
        const reason = pendingWriteMatchReason(write, batch.id, table, target);
        return reason ? [reason] : [];
      });
      if (batchReasons.length === 0) continue;

      pending.push(batch.promise);
      reasons.push(...batchReasons);
    }

    if (pending.length > 0) {
      this.emitDebugEvent({
        type: "pending-persistence-wait",
        tableName: table.tableName,
        indexName: String(indexName),
        clauses,
        selectOptions,
        reasons,
      });
      yield* unwrap(Promise.allSettled(pending).then(() => undefined));
    }
    this.throwIfCrashed();
  }

  private emitDebugEvent(event: HybridDBDebugEvent): void {
    if (!this.debug) return;

    if (typeof this.debug === "function") {
      this.debug(event);
      return;
    }

    if (event.type === "pending-persistence-wait") {
      console.debug("HybridDB pending persistence wait", {
        tableName: event.tableName,
        indexName: event.indexName,
        reasonCount: event.reasons.length,
        reasons: event.reasons,
      });
      return;
    }

    if (event.type === "persistence-failure") {
      console.debug("HybridDB persistence failure", {
        batchId: event.batchId,
        writeCount: event.writeCount,
        attempt: event.attempt,
        maxAttempts: event.maxAttempts,
        retryDelayMs: event.retryDelayMs,
        willRetry: event.willRetry,
        error: event.error,
      });
      return;
    }

    console.debug("HybridDB persistent scan", {
      scope: event.scope,
      tableName: event.tableName,
      indexName: event.indexName,
      targetKey: event.targetKey,
      targetIntervals: event.targetIntervals,
      cachedIntervals: event.cachedIntervals,
      uncoveredIntervals: event.uncoveredIntervals,
      limitedCacheProbe: event.limitedCacheProbe,
    });
  }

  private emitPersistenceFailureDebugEvent(
    batchId: number,
    writes: HybridPendingWrite[],
    failure: HybridPersistenceFailure,
  ): void {
    this.emitDebugEvent({
      type: "persistence-failure",
      batchId,
      writeCount: writes.length,
      ...failure,
    });
  }

  emitPersistentScanDebugEvent(
    scope: HybridDBPersistentScanDebugEvent["scope"],
    table: TableDefinition,
    indexName: string | number | symbol,
    clauses: WhereClause[],
    selectOptions: SelectOptions | undefined,
    info: HybridPersistentScanDebugInfo,
  ): void {
    if (!this.debug) return;
    this.emitDebugEvent({
      type: "persistent-scan",
      scope,
      tableName: table.tableName,
      indexName: String(indexName),
      clauses,
      selectOptions,
      targetKey: info.target.key,
      indexCols: info.target.indexCols,
      targetIntervals: info.target.intervals,
      cachedIntervals: info.cached,
      uncoveredIntervals: info.uncovered,
      limitedCacheProbe: info.limitedCacheProbe,
    });
  }
}

class HybridDBReadonlyTx implements HyperDBTx {
  private hybridDB: HybridDB;
  private state: HybridReadonlyTxState;
  private traits: Trait[];

  constructor(
    hybridDB: HybridDB,
    state: HybridReadonlyTxState = createHybridReadonlyTxState(),
    traits: Trait[] = [],
  ) {
    this.hybridDB = hybridDB;
    this.state = state;
    this.traits = traits;
  }

  withTraits<TTrait extends Trait>(...traits: TTrait[]): HyperDBTx {
    return new HybridDBReadonlyTx(this.hybridDB, this.state, [
      ...this.traits,
      ...traits,
    ]);
  }

  getTraits(): Trait[] {
    return [...this.traits, ...this.hybridDB.getTraits()];
  }

  getId(): string {
    return this.hybridDB.getId();
  }

  getDBName(): string | undefined {
    return this.hybridDB.getDBName?.();
  }

  getTracer(): HyperDBTracerOption | undefined {
    return this.hybridDB.getTracer?.();
  }

  getOptions(): CodecOptions {
    return this.hybridDB.getOptions?.() ?? DEFAULT_CODEC_OPTIONS;
  }

  canUseReadonlyTransactionsForSelectors(): boolean {
    return false;
  }

  *loadTables(): Generator<DBCmd, void> {
    throw new Error("Not supported");
  }

  *preloadTables<const TSpecs extends readonly HybridPreloadTableSpecInput[]>(
    _specs: TSpecs & ValidateHybridPreloadTableSpecs<TSpecs>,
  ): Generator<DBCmd, void> {
    throw new Error(
      "preloadTables is not supported inside HybridDB transactions",
    );
  }

  *beginTx(
    _mode: DBTransactionMode = "readwrite",
  ): Generator<DBCmd, HyperDBTx> {
    this.throwIfDone();
    this.hybridDB.throwIfCrashed();
    this.state.txCounter.val++;
    return this;
  }

  *intervalScan<
    TTable extends TableDefinition,
    K extends keyof ExtractIndexes<TTable>,
  >(
    table: TTable,
    indexName: K,
    clauses: WhereClause[],
    selectOptions?: SelectOptions,
  ): Generator<DBCmd, ExtractSchema<TTable>[]> {
    this.throwIfDone();
    this.hybridDB.throwIfCrashed();
    const { hybridDB } = this;
    const { cache, state } = hybridDB;
    const selectEvent = getCurrentSelectEventForDB(this);
    const traceContext = getDriverTraceContextForDB(this);
    const getPrimaryForRead = function* (
      this: HybridDBReadonlyTx,
    ): Generator<DBCmd, HyperDB> {
      const { primary } = this.hybridDB;
      const tracePrimary = withDriverTraceContextTrait(primary, traceContext);
      if (!tracePrimary.canUseReadonlyTransactionsForSelectors()) {
        return tracePrimary;
      }
      const lock = this.state.primaryTxLock;
      if (!lock.tryAcquire()) yield* unwrap(lock.acquireAsync());
      try {
        this.state.primaryTx ??= yield* tracePrimary.beginTx("readonly");
      } finally {
        lock.release();
      }
      return withDriverTraceContextTrait(this.state.primaryTx, traceContext);
    }.bind(this);
    const cachedRows = yield* scanCachedWithoutLock(
      state,
      withDriverTraceContextTrait(cache, traceContext),
      selectEvent,
      table,
      indexName,
      clauses,
      selectOptions,
    );
    if (cachedRows) return cachedRows;

    return yield* hybridDB.scanMiss(
      "readonly-tx",
      getPrimaryForRead,
      withDriverTraceContextTrait(cache, traceContext),
      selectEvent,
      table,
      indexName,
      clauses,
      selectOptions,
    );
  }

  *insert<TTable extends TableDefinition>(
    _table: TTable,
    _records: ExtractSchemaInput<TTable>[],
  ): Generator<DBCmd, void> {
    throw new HyperDBError(
      "READONLY_TRANSACTION",
      "Cannot write through a readonly transaction",
    );
  }

  *upsert<TTable extends TableDefinition>(
    _table: TTable,
    _records: ExtractSchemaInput<TTable>[],
  ): Generator<DBCmd, void> {
    throw new HyperDBError(
      "READONLY_TRANSACTION",
      "Cannot write through a readonly transaction",
    );
  }

  *delete<TTable extends TableDefinition>(
    _table: TTable,
    _ids: string[],
  ): Generator<DBCmd, void> {
    throw new HyperDBError(
      "READONLY_TRANSACTION",
      "Cannot write through a readonly transaction",
    );
  }

  *commit(): Generator<DBCmd, void> {
    yield* this.rollback();
  }

  *rollback(): Generator<DBCmd, void> {
    this.throwIfDone();
    this.state.txCounter.val--;
    if (this.state.txCounter.val !== 0) return;

    this.state.rollbacked.val = true;
    if (this.state.primaryTx) {
      yield* this.state.primaryTx.rollback();
    }
  }

  private throwIfDone(): void {
    if (this.state.rollbacked.val) {
      throw new HyperDBError(
        "TRANSACTION_FINISHED",
        "Cannot modify a rollbacked tx",
      );
    }
  }
}

class HybridDBTx implements HyperDBTx {
  private hybridDB: HybridDB;
  private cacheTx: HyperDBTx;
  private state: HybridDBTxState;
  private traits: Trait[];

  constructor(
    hybridDB: HybridDB,
    cacheTx: HyperDBTx,
    releaseLock: () => void,
    state: HybridDBTxState = createHybridDBTxState(releaseLock),
    traits: Trait[] = [],
  ) {
    this.hybridDB = hybridDB;
    this.cacheTx = cacheTx;
    this.state = state;
    this.traits = traits;
  }

  withTraits<TTrait extends Trait>(...traits: TTrait[]): HyperDBTx {
    return new HybridDBTx(
      this.hybridDB,
      this.cacheTx,
      this.state.releaseLock,
      this.state,
      [...this.traits, ...traits],
    );
  }

  getTraits(): Trait[] {
    return [...this.traits, ...this.hybridDB.getTraits()];
  }

  getId(): string {
    return this.hybridDB.getId();
  }

  getDBName(): string | undefined {
    return this.hybridDB.getDBName?.();
  }

  getTracer(): HyperDBTracerOption | undefined {
    return this.hybridDB.getTracer?.();
  }

  getOptions(): CodecOptions {
    return this.hybridDB.getOptions?.() ?? DEFAULT_CODEC_OPTIONS;
  }

  canUseReadonlyTransactionsForSelectors(): boolean {
    return false;
  }

  *loadTables(): Generator<DBCmd, void> {
    throw new Error("Not supported");
  }

  *preloadTables<const TSpecs extends readonly HybridPreloadTableSpecInput[]>(
    _specs: TSpecs & ValidateHybridPreloadTableSpecs<TSpecs>,
  ): Generator<DBCmd, void> {
    throw new Error(
      "preloadTables is not supported inside HybridDB transactions",
    );
  }

  *beginTx(
    _mode: DBTransactionMode = "readwrite",
  ): Generator<DBCmd, HyperDBTx> {
    this.throwIfDone();
    this.hybridDB.throwIfCrashed();
    this.state.txCounter.val++;
    return this;
  }

  *intervalScan<
    TTable extends TableDefinition,
    K extends keyof ExtractIndexes<TTable>,
  >(
    table: TTable,
    indexName: K,
    clauses: WhereClause[],
    selectOptions?: SelectOptions,
  ): Generator<DBCmd, ExtractSchema<TTable>[]> {
    this.throwIfDone();
    this.hybridDB.throwIfCrashed();
    const traceContext = getDriverTraceContextForDB(this);
    const { hybridDB } = this;
    return yield* hybridIntervalScan(
      withDriverTraceContextTrait(hybridDB.primary, traceContext),
      withDriverTraceContextTrait(this.cacheTx, traceContext),
      this.state.cachedIntervals,
      getCurrentSelectEventForDB(this),
      table,
      indexName,
      clauses,
      selectOptions,
      {
        additionalCachedIntervals: [hybridDB.state.cachedIntervals],
        onPersistentScan: (info) => {
          hybridDB.emitPersistentScanDebugEvent(
            "readwrite-tx",
            table,
            indexName,
            clauses,
            selectOptions,
            info,
          );
        },
        beforePersistentScan: function* (target: IntervalTarget) {
          yield* hybridDB.waitForPendingPersistenceForScan(
            table,
            indexName,
            clauses,
            selectOptions,
            target,
          );
        },
        filterPersistentRows: (_target, rows) => {
          const ownPendingIds = this.state.pendingIdsByTable.get(table);
          const loaded = ownPendingIds
            ? rows.filter((row) => !ownPendingIds.has(row.id))
            : rows;
          this.trackUncachedRows(
            table,
            loaded.map((row) => row.id),
          );
          this.trackLoadedRows(
            table,
            loaded.map((row) => String(row.id)),
          );
          return loaded;
        },
        returnCacheAfterPersistentScan: (target) =>
          pendingWritesMatchTarget(this.state.pendingWrites, table, target),
      },
    );
  }

  *insert<TTable extends TableDefinition>(
    table: TTable,
    records: ExtractSchemaInput<TTable>[],
  ): Generator<DBCmd, void> {
    this.throwIfDone();
    this.hybridDB.throwIfCrashed();
    const traceContext = getDriverTraceContextForDB(this);
    const snapshots = cloneDeep(records);
    yield* withDriverTraceContextTrait(this.cacheTx, traceContext).insert(
      table,
      snapshots,
    );
    if (this.cacheTx.getOptions?.().freezeRows) deepFreeze(records);
    this.trackUncachedRows(
      table,
      snapshots.map((record) => record.id),
    );
    for (const record of snapshots as Row[]) {
      this.pushPendingWrite({
        table,
        id: record.id,
        newValue: record,
        oldValueKnown: true,
      });
    }
  }

  *upsert<TTable extends TableDefinition>(
    table: TTable,
    records: ExtractSchemaInput<TTable>[],
  ): Generator<DBCmd, void> {
    this.throwIfDone();
    this.hybridDB.throwIfCrashed();
    const traceContext = getDriverTraceContextForDB(this);
    const snapshots = cloneDeep(records);
    const previousRecords = yield* this.getCachedRowsById(
      table,
      snapshots.map((record) => record.id),
    );
    yield* withDriverTraceContextTrait(this.cacheTx, traceContext).upsert(
      table,
      snapshots,
    );
    if (this.cacheTx.getOptions?.().freezeRows) deepFreeze(records);
    this.trackUncachedRows(
      table,
      snapshots.map((record) => record.id),
    );
    for (const record of snapshots as Row[]) {
      const oldValue = previousRecords.get(record.id);
      this.pushPendingWrite({
        table,
        id: record.id,
        oldValue,
        newValue: record,
        oldValueKnown: oldValue !== undefined,
      });
    }
  }

  *delete<TTable extends TableDefinition>(
    table: TTable,
    ids: string[],
  ): Generator<DBCmd, void> {
    this.throwIfDone();
    this.hybridDB.throwIfCrashed();
    const traceContext = getDriverTraceContextForDB(this);
    const previousRecords = yield* this.getCachedRowsById(table, ids);
    yield* withDriverTraceContextTrait(this.cacheTx, traceContext).delete(
      table,
      ids,
    );
    for (const id of ids) {
      const oldValue = previousRecords.get(id);
      this.pushPendingWrite({
        table,
        id,
        oldValue,
        oldValueKnown: oldValue !== undefined,
      });
    }
  }

  private pushPendingWrite(write: HybridPendingWrite): void {
    this.state.pendingWrites.push(write);
    let ids = this.state.pendingIdsByTable.get(write.table);
    if (!ids) {
      ids = new Set();
      this.state.pendingIdsByTable.set(write.table, ids);
    }
    ids.add(write.id);
  }

  *commit(): Generator<DBCmd, void> {
    this.throwIfDone();
    this.state.txCounter.val--;
    if (this.state.txCounter.val !== 0) return;

    let releaseAcceptedCommit: (() => void) | undefined;
    try {
      // Checked inside the try so the finally still releases the lock. A
      // crashed or closing DB must not publish new cache/coverage state or
      // enqueue persistence that can never reach the primary.
      this.hybridDB.throwIfCrashed();
      this.hybridDB.throwIfPersistenceFull(this.state.pendingWrites);
      // Accepted: close() now waits for this commit to enqueue its batch.
      releaseAcceptedCommit = this.hybridDB.acceptCommit();
      // Uncached rows served this transaction's reads; they reach the
      // primary through the persistence batch, never the shared cache.
      for (const [table, ids] of this.state.uncachedRowIds) {
        yield* this.cacheTx.delete(table, [...ids]);
      }
      yield* this.cacheTx.commit();
      for (const write of this.state.pendingWrites) {
        markMissReadsChanged(this.hybridDB.state, write.table.tableName, [
          write.id,
        ]);
      }
      for (const [tableName, ids] of this.state.loadedRowIds) {
        markMissReadsChanged(this.hybridDB.state, tableName, ids);
      }
      mergeExactUniqhashWriteCoverage(
        this.state.cachedIntervals,
        this.state.pendingWrites.filter(
          (write) => !this.hybridDB.isUncached(write.table),
        ),
      );
      dropUncachedCoverage(
        this.state.cachedIntervals,
        this.hybridDB.state.uncachedTableNames,
      );
      this.hybridDB.mergeTxCoverage(this.state.cachedIntervals);
      this.hybridDB.enqueuePersistence(
        [...this.state.pendingWrites],
        getDriverTraceContextForDB(this),
      );
      this.state.committed.val = true;
    } catch (error) {
      try {
        yield* this.cacheTx.rollback();
      } catch {
        // Preserve the original commit error.
      }
      this.state.rollbacked.val = true;
      throw error;
    } finally {
      releaseAcceptedCommit?.();
      this.state.releaseLock();
    }
  }

  *rollback(): Generator<DBCmd, void> {
    if (this.state.rollbacked.val) return;
    this.throwIfDone();
    let rollbackError: unknown;
    try {
      try {
        yield* this.cacheTx.rollback();
      } catch (error) {
        rollbackError ??= error;
      }
      this.state.rollbacked.val = true;
      if (rollbackError) {
        throw rollbackError;
      }
    } finally {
      this.state.releaseLock();
    }
  }

  private throwIfDone() {
    if (this.state.committed.val) {
      throw new HyperDBError(
        "TRANSACTION_FINISHED",
        "Cannot modify a committed tx",
      );
    }

    if (this.state.rollbacked.val) {
      throw new HyperDBError(
        "TRANSACTION_FINISHED",
        "Cannot modify a rollbacked tx",
      );
    }
  }

  private trackLoadedRows(table: TableDefinition, ids: string[]): void {
    if (ids.length === 0) return;
    let tableIds = this.state.loadedRowIds.get(table.tableName);
    if (!tableIds) {
      tableIds = new Set();
      this.state.loadedRowIds.set(table.tableName, tableIds);
    }
    for (const id of ids) tableIds.add(id);
  }

  private trackUncachedRows(table: TableDefinition, ids: string[]): void {
    if (ids.length === 0 || !this.hybridDB.isUncached(table)) return;
    let tableIds = this.state.uncachedRowIds.get(table);
    if (!tableIds) {
      tableIds = new Set();
      this.state.uncachedRowIds.set(table, tableIds);
    }
    for (const id of ids) tableIds.add(id);
  }

  private *getCachedRowsById<TTable extends TableDefinition>(
    table: TTable,
    ids: string[],
  ): Generator<DBCmd, Map<string, Row>> {
    if (ids.length === 0) return new Map();

    const rows = (yield* this.cacheTx.intervalScan(
      table,
      table.idIndexName as keyof ExtractIndexes<TTable>,
      ids.map((id) => ({ eq: [{ col: "id", val: id }] })),
    )) as Row[];
    return new Map(rows.map((row) => [row.id, row]));
  }
}
