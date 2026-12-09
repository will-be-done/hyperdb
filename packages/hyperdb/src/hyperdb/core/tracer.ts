import type {
  SelectOptions,
  Trait,
  TupleScanOptions,
  Value,
  WhereClause,
} from "./primitives";
import type { DBDriverTraceContext } from "./driver";

export type TraceKind = "action" | "selector" | "unknown";
export type TraceStatus = "running" | "success" | "error";
export type TraceQueryOrder = "asc" | "desc";
export type CommandEventKind = "select";
export type MutationEventKind = "insert" | "upsert" | "delete";
export type TraceStartOn = "devtoolOpen" | "load";
export type SelectScanSource = "in-mem" | "persist";

/**
 * What a traced command first waited on. `select`, `insert`, `upsert`, and
 * `delete` name the table whose storage access suspended the command. `begin`
 * is a wait to start the transaction (another transaction's lock, or the
 * driver), `commit` a commit that awaited storage.
 */
export type TraceAwait = {
  op: "begin" | "select" | "insert" | "upsert" | "delete" | "commit" | "other";
  tableName?: string;
  index?: string;
};

export type TraceOptions = {
  enabled: boolean;
  startOn: TraceStartOn;
};

export const defaultTraceOptions: TraceOptions = Object.freeze({
  enabled: true,
  startOn: "devtoolOpen",
});

export type TraceError = {
  name?: string;
  message: string;
  stack?: string;
};

export type TraceFrameMeta = {
  id: string;
  kind: TraceKind;
  name: string;
  arg: unknown;
  trace?: TraceOptions;
  skipRootTrace?: boolean;
  skipChildTrace?: boolean;
};

export type TraceFrame = {
  id: string;
  parentId?: string;
  kind: TraceKind;
  name: string;
  arg: unknown;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  status: TraceStatus;
  error?: TraceError;
  cached?: boolean;
  children: TraceFrame[];
  commandIds: string[];
  mutationIds: string[];
};

export type SelectCommandEvent = {
  id: string;
  frameId: string;
  kind: CommandEventKind;
  tableName: string;
  index: string;
  where: Required<WhereClause>[];
  bounds: SelectTraceInput["bounds"];
  limit?: SelectOptions["limit"];
  order?: TraceQueryOrder;
  source?: SelectScanSource;
  resultCount?: number;
  result?: unknown[];
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  status: TraceStatus;
  error?: TraceError;
};

export type MutationEvent = {
  id: string;
  frameId: string;
  kind: MutationEventKind;
  tableName: string;
  rows?: unknown[];
  ids?: string[];
  oldValue?: unknown[];
  newValue?: unknown[];
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  status: TraceStatus;
  error?: TraceError;
};

export type RootTrace = {
  id: string;
  dbId?: string;
  dbLabel?: string;
  kind: TraceKind;
  name: string;
  arg: unknown;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  status: TraceStatus;
  error?: TraceError;
  frames: TraceFrame[];
  commandEvents: SelectCommandEvent[];
  mutationEvents: MutationEvent[];
  /** Set when the command awaited a promise; absent means it ran sync. */
  awaited?: TraceAwait;
};

export type TraceContext = {
  trace: RootTrace;
  rootFrame: TraceFrame;
  frameStack: TraceFrame[];
  frameMetas: TraceFrameMeta[];
  rootMetaId?: string;
  store: HyperDBTracer;
  tracer: HyperDBTracer;
};

export type SelectTraceInput = {
  tableName: string;
  index: string;
  where: Required<WhereClause>[];
  bounds: TupleScanOptions[];
  limit?: SelectOptions["limit"];
  order?: TraceQueryOrder;
};

export type MutationTraceInput = {
  kind: MutationEventKind;
  tableName: string;
  rows?: unknown[];
  ids?: string[];
  oldValue?: unknown[];
  newValue?: unknown[];
};

export type MutationTracePatch = Partial<
  Pick<MutationEvent, "rows" | "ids" | "oldValue" | "newValue">
>;

export interface HyperDBTracer {
  startRootTrace(
    meta: TraceFrameMeta,
    db?: object,
    startedAt?: number,
  ): TraceContext | undefined;
  enterFramePath(
    context: TraceContext,
    path: TraceFrameMeta[] | undefined,
  ): TraceFrame;
  getCurrentTraceFrame(context: TraceContext): TraceFrame;
  getCurrentTraceFrameMeta(context: TraceContext): TraceFrameMeta;
  markTraceFrameCached(context: TraceContext, frame: TraceFrame): void;
  endTraceSuccess(context: TraceContext): void;
  endTraceError(context: TraceContext, error: unknown): void;
  beginSelectEvent(
    context: TraceContext,
    frame: TraceFrame,
    input: SelectTraceInput,
  ): SelectCommandEvent;
  endSelectEventSuccess(
    context: TraceContext,
    event: SelectCommandEvent,
    result: unknown[],
  ): void;
  endSelectEventError(
    context: TraceContext,
    event: SelectCommandEvent,
    error: unknown,
  ): void;
  beginMutationEvent(
    context: TraceContext,
    frame: TraceFrame,
    input: MutationTraceInput,
  ): MutationEvent;
  endMutationEventSuccess(
    context: TraceContext,
    event: MutationEvent,
    patch?: MutationTracePatch,
  ): void;
  endMutationEventError(
    context: TraceContext,
    event: MutationEvent,
    error: unknown,
  ): void;
}

export type HyperDBTracerOption = HyperDBTracer | "default" | "disabled";

let metaIdCounter = 0;
let defaultHyperDBTracer: HyperDBTracer | undefined;

const nextMetaId = (): string => {
  metaIdCounter += 1;
  return `meta-${metaIdCounter}`;
};

export const createTraceFrameMeta = (
  kind: TraceKind,
  name: string,
  arg: unknown,
  options: Pick<
    TraceFrameMeta,
    "trace" | "skipRootTrace" | "skipChildTrace"
  > = {},
): TraceFrameMeta => ({
  id: nextMetaId(),
  kind,
  name,
  arg,
  ...options,
});

export const anonymousTraceMeta = (): TraceFrameMeta =>
  createTraceFrameMeta("unknown", "anonymous", undefined);

export const setDefaultHyperDBTracer = (
  tracer: HyperDBTracer | undefined,
): void => {
  defaultHyperDBTracer = tracer;
};

export const getDefaultHyperDBTracer = (): HyperDBTracer | undefined =>
  defaultHyperDBTracer;

export type HyperDBTracerConfigured = {
  getTracer?: () => HyperDBTracerOption | undefined;
};

export const getTracerForDB = (
  db: HyperDBTracerConfigured,
): HyperDBTracer | undefined => {
  const dbTracer = db.getTracer?.();
  if (dbTracer === "disabled") return undefined;
  if (dbTracer === undefined || dbTracer === "default") {
    return defaultHyperDBTracer;
  }
  return dbTracer;
};

export const traceContextTraitType = "hyperdb.traceContext";

export type TraceContextTrait = Trait & {
  type: typeof traceContextTraitType;
  traceContext: TraceContext;
};

export const traceContextTrait = (
  traceContext: TraceContext,
): TraceContextTrait => ({
  type: traceContextTraitType,
  traceContext,
});

export const isTraceContextTrait = (trait: Trait): trait is TraceContextTrait =>
  trait.type === traceContextTraitType && "traceContext" in trait;

export const getTraceContextFromTraits = (
  traits: Trait[],
): TraceContext | undefined => {
  for (let index = traits.length - 1; index >= 0; index -= 1) {
    const trait = traits[index];
    if (trait && isTraceContextTrait(trait)) {
      return trait.traceContext;
    }
  }
};

export const getTraceContextForDB = (db: {
  getTraits(): Trait[];
}): TraceContext | undefined => getTraceContextFromTraits(db.getTraits());

export const withTraceContextTrait = <
  TDB extends {
    getTraits(): Trait[];
    withTraits(...trait: Trait[]): unknown;
  },
>(
  db: TDB,
  context: TraceContext,
): TDB => {
  if (getTraceContextForDB(db) === context) {
    return db;
  }

  return db.withTraits(traceContextTrait(context)) as TDB;
};

export const driverTraceContextTraitType = "hyperdb.driverTraceContext";

export type DriverTraceContextTrait = Trait & {
  type: typeof driverTraceContextTraitType;
  traceContext: DBDriverTraceContext;
};

export const driverTraceContextTrait = (
  traceContext: DBDriverTraceContext,
): DriverTraceContextTrait => ({
  type: driverTraceContextTraitType,
  traceContext,
});

export const isDriverTraceContextTrait = (
  trait: Trait,
): trait is DriverTraceContextTrait =>
  trait.type === driverTraceContextTraitType && "traceContext" in trait;

export const getDriverTraceContextFromTraits = (
  traits: Trait[],
): DBDriverTraceContext | undefined => {
  for (let index = traits.length - 1; index >= 0; index -= 1) {
    const trait = traits[index];
    if (trait && isDriverTraceContextTrait(trait)) {
      return trait.traceContext;
    }
  }
};

export const getDriverTraceContextForDB = (db: {
  getTraits(): Trait[];
}): DBDriverTraceContext | undefined =>
  getDriverTraceContextFromTraits(db.getTraits());

export const driverTraceContextFromFrameMeta = (
  meta: TraceFrameMeta | undefined,
  parent?: DBDriverTraceContext,
): DBDriverTraceContext | undefined => {
  if (!meta) return undefined;

  return {
    kind: meta.kind,
    name: meta.name,
    runId: meta.id,
    parentRunId: parent?.runId,
  };
};

export const withDriverTraceContextTrait = <
  TDB extends {
    getTraits(): Trait[];
    withTraits(...trait: Trait[]): unknown;
  },
>(
  db: TDB,
  context: DBDriverTraceContext | undefined,
): TDB => {
  if (!context) return db;

  const current = getDriverTraceContextForDB(db);
  if (
    current?.runId === context.runId &&
    current.parentRunId === context.parentRunId &&
    current.name === context.name &&
    current.kind === context.kind
  ) {
    return db;
  }

  return db.withTraits(driverTraceContextTrait(context)) as TDB;
};

export const currentSelectEventTraitType = "hyperdb.currentSelectEvent";

// Traits HyperDB uses to carry its own execution context (tracing) through
// withTraits(). They are not part of a write's meaning, so user-facing trait
// lists leave them out.
const internalTraitTypes: ReadonlySet<string> = new Set([
  traceContextTraitType,
  driverTraceContextTraitType,
  currentSelectEventTraitType,
]);

/** Removes HyperDB's internal execution-context traits from a trait list. */
export const withoutInternalTraits = (traits: Trait[]): Trait[] =>
  traits.some((trait) => internalTraitTypes.has(trait.type))
    ? traits.filter((trait) => !internalTraitTypes.has(trait.type))
    : traits;

export type CurrentSelectEventTrait = Trait & {
  type: typeof currentSelectEventTraitType;
  event: SelectCommandEvent;
};

export const currentSelectEventTrait = (
  event: SelectCommandEvent,
): CurrentSelectEventTrait => ({
  type: currentSelectEventTraitType,
  event,
});

export const isCurrentSelectEventTrait = (
  trait: Trait,
): trait is CurrentSelectEventTrait =>
  trait.type === currentSelectEventTraitType && "event" in trait;

export const getCurrentSelectEventFromTraits = (
  traits: Trait[],
): SelectCommandEvent | undefined => {
  for (let index = traits.length - 1; index >= 0; index -= 1) {
    const trait = traits[index];
    if (trait && isCurrentSelectEventTrait(trait)) {
      return trait.event;
    }
  }
};

export const getCurrentSelectEventForDB = (db: {
  getTraits(): Trait[];
}): SelectCommandEvent | undefined =>
  getCurrentSelectEventFromTraits(db.getTraits());

export const withCurrentSelectEventTrait = <
  TDB extends {
    getTraits(): Trait[];
    withTraits(...trait: Trait[]): unknown;
  },
>(
  db: TDB,
  event: SelectCommandEvent,
): TDB => {
  if (getCurrentSelectEventForDB(db) === event) {
    return db;
  }

  return db.withTraits(currentSelectEventTrait(event)) as TDB;
};

export type SerializableTraceValue = string | number | boolean | null | Value;

/** Keeps the first await: later ones usually wait behind it. */
export const recordTraceAwait = (
  context: TraceContext,
  cause: TraceAwait,
): void => {
  context.trace.awaited ??= cause;
};
