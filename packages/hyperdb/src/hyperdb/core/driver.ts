/* eslint-disable @typescript-eslint/no-explicit-any */
import type { DBCmd } from "../commands/async";
import type { TableDefinition } from "../schema/table";
import type { Row, SelectOptions, WhereClause } from "./primitives";

export type DBTransactionMode = "readonly" | "readwrite";

export type DBDriverTraceContext = {
  kind: "action" | "selector" | "unknown";
  name: string;
  runId: string;
  parentRunId?: string;
};

export type DBDriverOperationOptions = {
  traceContext?: DBDriverTraceContext;
};

export type BaseDBDriverOperations = {
  intervalScan(
    table: string,
    indexName: string,
    clauses: WhereClause[],
    selectOptions: SelectOptions,
    options?: DBDriverOperationOptions,
  ): Generator<DBCmd, unknown[]>;
  insert(
    tableName: string,
    values: Row[],
    options?: DBDriverOperationOptions,
  ): Generator<DBCmd>;
  upsert(
    tableName: string,
    values: Row[],
    options?: DBDriverOperationOptions,
  ): Generator<DBCmd>;
  delete(
    tableName: string,
    values: string[],
    options?: DBDriverOperationOptions,
  ): Generator<DBCmd>;
};

export interface DBDriver extends BaseDBDriverOperations {
  loadTables(table: TableDefinition<any, any>[]): Generator<DBCmd>;
  /**
   * Internal bulk-read capability used by runtimes that build derived indexes
   * during startup. Unlike `intervalScan`, this does not require a logical
   * full-scan index on the table.
   */
  scanAll?(
    tableName: string,
    options?: DBDriverOperationOptions,
  ): Generator<DBCmd, unknown[]>;
  /** Internal bulk read of every stored ID, without decoding rows. */
  scanIds?(
    tableName: string,
    options?: DBDriverOperationOptions,
  ): Generator<DBCmd, string[]>;
  beginTx(
    mode?: DBTransactionMode,
    options?: DBDriverOperationOptions,
  ): Generator<DBCmd, DBDriverTX>;
  canUseReadonlyTransactionsForSelectors(): boolean;
  /** Releases resources the driver owns. Handles passed in by the caller stay open. */
  close?(): void;
}

export interface DBDriverTX extends BaseDBDriverOperations {
  commit(): Generator<DBCmd>;
  rollback(): Generator<DBCmd>;
}
