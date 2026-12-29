import type { DBCmd } from "../commands/async";
import type { DBTransactionMode } from "./driver";
import type { CodecOptions } from "../storage/codec";
import type {
  ExtractIndexes,
  ExtractSchema,
  ExtractSchemaInput,
  TableDefinition,
} from "../schema/table";
import type { SelectOptions, Trait, WhereClause } from "./primitives";
import type { HyperDBTracerOption } from "./tracer";
import type { Op } from "../runtime/ops";

export type HybridPreloadTableSpec<
  TTable extends TableDefinition = TableDefinition,
> = {
  table: TTable;
  scanIndex: Extract<keyof ExtractIndexes<TTable>, string | number>;
  coverageIndexes?: readonly Extract<
    keyof ExtractIndexes<TTable>,
    string | number
  >[];
  /**
   * Load the table in pages of this many rows, releasing the lock between
   * pages so other reads and writes run during the preload. The scan index
   * must end with the `id` column.
   */
  pageSize?: number;
};

export type HybridPreloadTableSpecInput = {
  table: TableDefinition;
  scanIndex: string | number;
  coverageIndexes?: readonly (string | number)[];
  pageSize?: number;
};

export type ValidateHybridPreloadTableSpecs<
  TSpecs extends readonly HybridPreloadTableSpecInput[],
> = {
  readonly [K in keyof TSpecs]: TSpecs[K] extends { table: infer TTable }
    ? TTable extends TableDefinition
      ? HybridPreloadTableSpec<TTable>
      : never
    : never;
};

export type HybridIndexKeysSpec<
  TTable extends TableDefinition = TableDefinition,
> = {
  table: TTable;
  indexes: readonly Extract<keyof ExtractIndexes<TTable>, string | number>[];
};

export type HybridIndexKeysSpecInput = {
  table: TableDefinition;
  indexes: readonly (string | number)[];
};

export type ValidateHybridIndexKeysSpecs<
  TSpecs extends readonly HybridIndexKeysSpecInput[],
> = {
  readonly [K in keyof TSpecs]: TSpecs[K] extends { table: infer TTable }
    ? TTable extends TableDefinition
      ? HybridIndexKeysSpec<TTable>
      : never
    : never;
};

export type HybridRefreshRead = {
  table: TableDefinition;
  ids: readonly string[];
};

export interface HyperDB {
  intervalScan<
    TTable extends TableDefinition,
    K extends keyof ExtractIndexes<TTable>,
  >(
    table: TTable,
    indexName: K,
    clauses: WhereClause[],
    selectOptions?: SelectOptions,
  ): Generator<DBCmd, ExtractSchema<TTable>[]>;
  insert<TTable extends TableDefinition>(
    table: TTable,
    records: ExtractSchemaInput<TTable>[],
  ): Generator<DBCmd, void>;
  upsert<TTable extends TableDefinition>(
    table: TTable,
    records: ExtractSchemaInput<TTable>[],
  ): Generator<DBCmd, void>;
  delete<TTable extends TableDefinition>(
    table: TTable,
    ids: string[],
  ): Generator<DBCmd, void>;
  // Generic so trait literals may carry extra fields next to `type`.
  withTraits<TTrait extends Trait>(...traits: TTrait[]): HyperDB;
  getTraits(): Trait[];
  getId(): string;
  getDBName?(): string | undefined;
  getTracer?(): HyperDBTracerOption | undefined;
  getOptions?(): CodecOptions;
  canUseReadonlyTransactionsForSelectors(): boolean;

  beginTx(mode?: DBTransactionMode): Generator<DBCmd, HyperDBTx>;
  waitForPersistence?(): Generator<DBCmd, void>;
  /**
   * Flushes pending persistence, releases driver resources, and unregisters
   * the DB from devtools discovery. Later operations throw `DB_CLOSED`.
   */
  close?(): Generator<DBCmd, void>;
  /** True once close() has started; the runtime no longer serves operations. */
  readonly isClosed?: boolean;
  /**
   * The in-memory cache of a hybrid runtime, if any. Selector preloading primes
   * its results there so later cached reads start warm.
   */
  getCacheDB?(): HyperDB | undefined;
  /** True when a hybrid runtime keeps the table out of its cache. */
  isUncached?(table: TableDefinition): boolean;
  /** @internal Every stored ID of the table. */
  scanIds?(table: TableDefinition): Generator<DBCmd, string[]>;
  /**
   * Loads the set of stored IDs of each table into a hybrid runtime, so an ID
   * lookup that misses the set is answered without reading the primary.
   */
  preloadIds?(tables: readonly TableDefinition[]): Generator<DBCmd, void>;
  /** @internal Every stored row of the table. */
  scanAll?<TTable extends TableDefinition>(
    table: TTable,
  ): Generator<DBCmd, ExtractSchema<TTable>[]>;
  /**
   * Loads the keys of btree indexes into a hybrid runtime, without their rows,
   * so a range scan over keys that no stored row has is answered without
   * reading the primary.
   */
  preloadIndexKeys?<const TSpecs extends readonly HybridIndexKeysSpecInput[]>(
    specs: TSpecs & ValidateHybridIndexKeysSpecs<TSpecs>,
  ): Generator<DBCmd, void>;
  /**
   * Rereads rows by ID from a hybrid runtime's primary, in one readonly
   * transaction where the driver supports it, and replaces their cached
   * copies. Returns the cache changes; hooks do not run.
   */
  refresh?(reads: readonly HybridRefreshRead[]): Generator<DBCmd, Op[]>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  loadTables(tables: TableDefinition<any, any>[]): Generator<DBCmd, void>;
  preloadTables<const TSpecs extends readonly HybridPreloadTableSpecInput[]>(
    specs: TSpecs & ValidateHybridPreloadTableSpecs<TSpecs>,
  ): Generator<DBCmd, void>;
}

export interface HyperDBTx extends HyperDB {
  commit(): Generator<DBCmd, void>;
  rollback(): Generator<DBCmd, void>;
}
