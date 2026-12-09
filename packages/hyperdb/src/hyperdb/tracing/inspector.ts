import type {
  RootTrace,
  SelectScanSource,
  TraceAwait,
  TraceError,
  TraceKind,
  TraceStatus,
} from "../core/tracer";
import {
  formatCallTreeOperation,
  formatSelectQuery,
  getCallTreeOperationsFromLookup,
  getMutationDisplay,
  getTraceActionCount,
  getTraceMutatedRowCount,
  getTraceQueriedRowCount,
  groupCallTreeEvents,
  idOrder,
  mutationRecordCount,
  type CallTreeOperation,
  type CallTreeOperationLookup,
  type MutationDisplaySection,
} from "./format";
import { getRegisteredHyperDBs } from "./registry";
import { safeSerialize } from "./serialize";
import {
  HyperDBTraceStore,
  hyperDBTraceStore,
  traceIsFullyInMem,
  unassignedTraceDBKey,
  type TraceSortDir,
  type TraceSortField,
} from "./store";

export type TraceSummary = {
  id: string;
  name: string;
  kind: TraceKind;
  dbId?: string;
  dbLabel?: string;
  status: TraceStatus;
  startedAt: number;
  durationMs?: number;
  /** Finished without awaiting: no storage read, transaction wait, or async commit. */
  sync: boolean;
  /** Every select was served from memory. */
  inMem: boolean;
  /** The selector result was reused without running. */
  cached: boolean;
  /** What the command waited on first; absent when `sync`. */
  awaited?: TraceAwait;
  selectCount: number;
  queriedRowCount: number;
  actionCount: number;
  mutatedRowCount: number;
  persistSelects: { tableName: string; index: string }[];
  error?: string;
};

export type TraceListFilter = {
  /** Exact command name. */
  name?: string;
  /** Case-insensitive part of the command name. */
  nameIncludes?: string;
  kind?: TraceKind;
  /** A DB id or label, as `dbs()` lists them. */
  db?: string;
  status?: TraceStatus;
  /** Only traces that awaited or read storage: the devtool's "Not in-mem". */
  notInMem?: boolean;
  /** Hide selector results reused from cache. */
  skipCached?: boolean;
  sort?: TraceSortField;
  /** Default `desc`, newest or largest first. */
  dir?: TraceSortDir;
  /** Default 50. */
  limit?: number;
};

export type TraceCallTreeNode = {
  /** `@name` for a selector or action, `select table.index`, or `insert table`. */
  label: string;
  durationMs?: number;
  rows?: number;
  source?: SelectScanSource;
  cached?: boolean;
  children: TraceCallTreeNode[];
};

export type TraceQuery = {
  query: string;
  status: TraceStatus;
  source?: SelectScanSource;
  resultCount?: number;
  durationMs?: number;
  /** Returned rows, with `trace(id, { rows: true })`. */
  rows?: unknown[];
};

export type TraceMutation = {
  kind: "insert" | "upsert" | "delete";
  tableName: string;
  status: TraceStatus;
  count?: number;
  durationMs?: number;
  error?: TraceError;
  /** Inserted, deleted, and old/new rows, with `trace(id, { rows: true })`. */
  sections?: MutationDisplaySection[];
};

export type TraceDetail = TraceSummary & {
  arg: unknown;
  queries: TraceQuery[];
  mutations: TraceMutation[];
  /** The call tree as indented text, one operation per line. */
  callTree: string;
  tree?: TraceCallTreeNode;
};

export type TraceDBSummary = {
  id: string;
  label: string;
  traceCount: number;
};

export type HyperDBTraceInspector = {
  /** How to use this inspector. */
  help(): string;
  /**
   * Starts tracing without the devtool open. Call the result to stop. The
   * store keeps the newest `maxTraces` (1000 by default) and drops older ones.
   */
  record(options?: { maxTraces?: number }): () => void;
  /** Registered DBs and DBs that have traces. */
  dbs(): TraceDBSummary[];
  traces(filter?: TraceListFilter): TraceSummary[];
  trace(id: string, options?: { rows?: boolean }): TraceDetail | undefined;
  clear(): void;
};

const helpText = `HyperDB trace inspector (globalThis.__hyperdbTraces)

record({ maxTraces })  start tracing without the devtool open; returns
                  stop(). Only the newest maxTraces (default 1000) are kept;
                  a busy screen can produce hundreds per interaction.
clear()           drop recorded traces
dbs()             [{ id, label, traceCount }]
traces(filter?)   newest first; filter: { name, nameIncludes, kind:
                  "action"|"selector", db: id or label, status, notInMem,
                  skipCached, sort: "created"|"duration"|"rowsFetched",
                  dir: "asc"|"desc", limit (50) }
trace(id, { rows })  overview, queries (SQL-like), mutations, callTree text,
                  and tree; rows: true adds returned and mutated rows

sync: the command finished without awaiting anything, so its result was
visible in the same frame. awaited names what it waited on first: a storage
read by a select or by an upsert/delete looking up its old row, "begin" for a
transaction that waited for another one, or "commit". inMem: every select was
served from memory. User-triggered actions in a HybridDB app should be sync.`;

const plain = (value: unknown): unknown => {
  const { text } = safeSerialize(value);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
};

const summarize = (trace: RootTrace): TraceSummary => ({
  id: trace.id,
  name: trace.name,
  kind: trace.kind,
  dbId: trace.dbId,
  dbLabel: trace.dbLabel,
  status: trace.status,
  startedAt: trace.startedAt,
  durationMs: trace.durationMs,
  sync: trace.awaited === undefined,
  inMem: traceIsFullyInMem(trace),
  cached: trace.frames[0]?.cached === true,
  awaited: trace.awaited,
  selectCount: trace.commandEvents.length,
  queriedRowCount: getTraceQueriedRowCount(trace),
  actionCount: getTraceActionCount(trace),
  mutatedRowCount: getTraceMutatedRowCount(trace),
  persistSelects: trace.commandEvents
    .filter((event) => event.source === "persist")
    .map(({ tableName, index }) => ({ tableName, index })),
  error: trace.error?.message,
});

const isNotInMem = (trace: TraceSummary): boolean =>
  !trace.sync || !trace.inMem;

const matches = (trace: TraceSummary, filter: TraceListFilter): boolean =>
  (filter.name === undefined || trace.name === filter.name) &&
  (filter.nameIncludes === undefined ||
    trace.name.toLowerCase().includes(filter.nameIncludes.toLowerCase())) &&
  (filter.kind === undefined || trace.kind === filter.kind) &&
  (filter.db === undefined ||
    trace.dbId === filter.db ||
    trace.dbLabel === filter.db ||
    (filter.db === unassignedTraceDBKey && trace.dbId === undefined)) &&
  (filter.status === undefined || trace.status === filter.status) &&
  (filter.notInMem !== true || isNotInMem(trace)) &&
  (filter.skipCached !== true || !trace.cached);

const sortValue = (trace: TraceSummary, sort: TraceSortField): number => {
  if (sort === "duration") return trace.durationMs ?? 0;
  if (sort === "rowsFetched") return trace.queriedRowCount;
  return trace.startedAt;
};

const treeNode = (
  operation: CallTreeOperation,
  lookup: CallTreeOperationLookup,
): TraceCallTreeNode => {
  if (operation.kind === "frame") {
    return {
      label: formatCallTreeOperation(operation),
      durationMs: operation.frame.durationMs,
      ...(operation.frame.cached ? { cached: true } : {}),
      children: getCallTreeOperationsFromLookup(operation.frame, lookup).map(
        (child) => treeNode(child, lookup),
      ),
    };
  }
  if (operation.kind === "select") {
    return {
      label: formatCallTreeOperation(operation),
      durationMs: operation.event.durationMs,
      rows: operation.event.resultCount,
      source: operation.event.source,
      children: [],
    };
  }
  return {
    label: formatCallTreeOperation(operation),
    durationMs: operation.event.durationMs,
    rows: mutationRecordCount(operation.event),
    children: [],
  };
};

const formatMs = (durationMs: number | undefined): string =>
  durationMs === undefined
    ? "…"
    : `${Number.isInteger(durationMs) ? durationMs : durationMs.toFixed(1)}ms`;

const treeText = (node: TraceCallTreeNode, depth = 0): string[] => [
  [
    `${"  ".repeat(depth)}${node.label}`,
    formatMs(node.durationMs),
    node.rows === undefined
      ? undefined
      : `${node.rows} ${node.rows === 1 ? "row" : "rows"}`,
    node.source,
    node.cached ? "cached" : undefined,
  ]
    .filter(Boolean)
    .join("  "),
  ...node.children.flatMap((child) => treeText(child, depth + 1)),
];

const detail = (trace: RootTrace, withRows: boolean): TraceDetail => {
  const rootFrame = trace.frames[0];
  const lookup = groupCallTreeEvents(trace);
  const tree = rootFrame
    ? treeNode(
        {
          kind: "frame",
          id: rootFrame.id,
          startedAt: rootFrame.startedAt,
          order: idOrder(rootFrame.id),
          frame: rootFrame,
        },
        lookup,
      )
    : undefined;

  return {
    ...summarize(trace),
    arg: plain(trace.arg),
    queries: trace.commandEvents.map((event) => ({
      query: formatSelectQuery(event),
      status: event.status,
      source: event.source,
      resultCount: event.resultCount,
      durationMs: event.durationMs,
      ...(withRows && event.result
        ? { rows: plain(event.result) as unknown[] }
        : {}),
    })),
    mutations: trace.mutationEvents.map((event) => ({
      kind: event.kind,
      tableName: event.tableName,
      status: event.status,
      count: mutationRecordCount(event),
      error: event.error,
      durationMs: event.durationMs,
      ...(withRows
        ? {
            sections: plain(
              getMutationDisplay(event),
            ) as MutationDisplaySection[],
          }
        : {}),
    })),
    callTree: tree ? treeText(tree).join("\n") : "",
    tree,
  };
};

export const createTraceInspector = (
  store: HyperDBTraceStore = hyperDBTraceStore,
): HyperDBTraceInspector => ({
  help: () => helpText,
  record: (options = {}) => {
    if (options.maxTraces !== undefined) store.setMaxTraces(options.maxTraces);
    return store.activate();
  },
  dbs: () => {
    const byId = new Map<string, TraceDBSummary>();
    for (const db of getRegisteredHyperDBs()) {
      byId.set(db.id, { id: db.id, label: db.label, traceCount: 0 });
    }
    for (const trace of store.listTraces()) {
      const id = trace.dbId ?? unassignedTraceDBKey;
      const db = byId.get(id) ?? {
        id,
        label: trace.dbLabel ?? "Unknown DB",
        traceCount: 0,
      };
      db.traceCount += 1;
      byId.set(id, db);
    }
    return [...byId.values()];
  },
  traces: (filter = {}) => {
    const sort = filter.sort ?? "created";
    const direction = filter.dir === "asc" ? 1 : -1;
    return store
      .listTraces()
      .map(summarize)
      .filter((trace) => matches(trace, filter))
      .sort(
        (left, right) =>
          direction * (sortValue(left, sort) - sortValue(right, sort)) ||
          direction * (idOrder(left.id) - idOrder(right.id)),
      )
      .slice(0, filter.limit ?? 50);
  },
  trace: (id, options = {}) => {
    const trace = store.listTraces().find((item) => item.id === id);
    return trace ? detail(trace, options.rows === true) : undefined;
  },
  clear: () => store.clear(),
});

/**
 * Puts a trace inspector on `globalThis.__hyperdbTraces`, so tests, agents,
 * and the browser console can read what the devtool shows. `record: true`
 * starts tracing right away, without the devtool open, keeping the newest
 * `maxTraces`.
 */
export const exposeHyperDBTraces = (
  options: {
    store?: HyperDBTraceStore;
    record?: boolean;
    maxTraces?: number;
  } = {},
): HyperDBTraceInspector => {
  const inspector = createTraceInspector(options.store);
  if (options.record) inspector.record({ maxTraces: options.maxTraces });
  (globalThis as { __hyperdbTraces?: HyperDBTraceInspector }).__hyperdbTraces =
    inspector;
  return inspector;
};
