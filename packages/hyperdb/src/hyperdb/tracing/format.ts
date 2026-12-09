import type {
  MutationEvent,
  RootTrace,
  SelectCommandEvent,
  TraceFrame,
} from "../core/tracer";
import { safeSerialize } from "./serialize";

const mutationValuePreviewSize = 30;

const conditionOperators = [
  ["eq", "="],
  ["gt", ">"],
  ["gte", ">="],
  ["lt", "<"],
  ["lte", "<="],
] as const;

const identifierPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;

const formatIdentifier = (identifier: string): string =>
  identifierPattern.test(identifier)
    ? identifier
    : `"${identifier.replace(/"/g, '""')}"`;

const formatLiteral = (value: unknown): string => {
  if (typeof value === "string") return `'${value.replace(/'/g, "''")}'`;
  if (typeof value === "number")
    return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (value === null) return "NULL";
  return `'${safeSerialize(value).text.replace(/'/g, "''")}'`;
};

const formatWhereClause = (
  clause: SelectCommandEvent["where"][number],
): string => {
  const conditions = conditionOperators.flatMap(([key, operator]) =>
    clause[key].map(
      ({ col, val }) =>
        `${formatIdentifier(col)} ${operator} ${formatLiteral(val)}`,
    ),
  );

  return conditions.join(" AND ");
};

export const formatSelectQuery = (event: SelectCommandEvent): string => {
  const whereGroups = event.where.map(formatWhereClause).filter(Boolean);
  const lines = [
    `SELECT ${formatIdentifier(event.index)}`,
    `FROM ${formatIdentifier(event.tableName)}`,
  ];

  if (whereGroups.length === 1) {
    lines.push(`WHERE ${whereGroups[0]}`);
  } else if (whereGroups.length > 1) {
    lines.push(
      `WHERE ${whereGroups.map((group) => `(${group})`).join(" OR ")}`,
    );
  }

  if (event.order !== undefined) {
    lines.push(
      `ORDER BY ${formatIdentifier(event.index)} ${event.order.toUpperCase()}`,
    );
  }

  if (event.limit !== undefined) {
    lines.push(`LIMIT ${event.limit}`);
  }

  return `${lines.join("\n")};`;
};

export const getTraceQueriedRowCount = (trace: RootTrace): number =>
  trace.commandEvents.reduce(
    (total, event) => total + (event.resultCount ?? 0),
    0,
  );

const countActionFrames = (frame: TraceFrame): number =>
  (frame.kind === "action" ? 1 : 0) +
  frame.children.reduce((total, child) => total + countActionFrames(child), 0);

export const getTraceActionCount = (trace: RootTrace): number =>
  trace.frames.reduce((total, frame) => total + countActionFrames(frame), 0);

export type CallTreeOperation =
  | {
      kind: "frame";
      id: string;
      startedAt: number;
      order: number;
      frame: TraceFrame;
    }
  | {
      kind: "select";
      id: string;
      startedAt: number;
      order: number;
      event: SelectCommandEvent;
    }
  | {
      kind: "mutation";
      id: string;
      startedAt: number;
      order: number;
      event: MutationEvent;
    };

export type CallTreeOperationLookup = {
  selectsByFrameId: Map<string, SelectCommandEvent[]>;
  mutationsByFrameId: Map<string, MutationEvent[]>;
};

export const idOrder = (id: string): number => {
  const match = /-(\d+)$/.exec(id);
  return match ? Number(match[1]) : 0;
};

export const groupCallTreeEvents = (
  trace: RootTrace,
): CallTreeOperationLookup => {
  const selectsByFrameId = new Map<string, SelectCommandEvent[]>();
  const mutationsByFrameId = new Map<string, MutationEvent[]>();

  for (const event of trace.commandEvents) {
    const events = selectsByFrameId.get(event.frameId);
    if (events) events.push(event);
    else selectsByFrameId.set(event.frameId, [event]);
  }

  for (const event of trace.mutationEvents) {
    const events = mutationsByFrameId.get(event.frameId);
    if (events) events.push(event);
    else mutationsByFrameId.set(event.frameId, [event]);
  }

  return { selectsByFrameId, mutationsByFrameId };
};

export const getCallTreeOperationsFromLookup = (
  frame: TraceFrame,
  lookup: CallTreeOperationLookup,
): CallTreeOperation[] =>
  [
    ...(lookup.selectsByFrameId.get(frame.id) ?? []).map((event) => ({
      kind: "select" as const,
      id: event.id,
      startedAt: event.startedAt,
      order: idOrder(event.id),
      event,
    })),
    ...(lookup.mutationsByFrameId.get(frame.id) ?? []).map((event) => ({
      kind: "mutation" as const,
      id: event.id,
      startedAt: event.startedAt,
      order: idOrder(event.id),
      event,
    })),
    ...frame.children.map((child) => ({
      kind: "frame" as const,
      id: child.id,
      startedAt: child.startedAt,
      order: idOrder(child.id),
      frame: child,
    })),
  ].sort(
    (left, right) =>
      left.startedAt - right.startedAt || left.order - right.order,
  );

export const getCallTreeOperations = (
  frame: TraceFrame,
  trace: RootTrace,
): CallTreeOperation[] =>
  getCallTreeOperationsFromLookup(frame, groupCallTreeEvents(trace));

export const formatCallTreeOperation = (
  operation: CallTreeOperation,
): string => {
  if (operation.kind === "frame") {
    return `@${operation.frame.name}`;
  }

  if (operation.kind === "select") {
    return `select ${operation.event.tableName}.${operation.event.index}`;
  }

  return `${operation.event.kind} ${operation.event.tableName}`;
};

export const mutationRecordCount = (
  event: MutationEvent,
): number | undefined => {
  if (event.rows !== undefined) return event.rows.length;
  if (event.newValue !== undefined) return event.newValue.length;
  if (event.ids !== undefined) return event.ids.length;
  if (event.oldValue !== undefined) return event.oldValue.length;
  return undefined;
};

export const getTraceMutatedRowCount = (trace: RootTrace): number =>
  trace.mutationEvents.reduce(
    (total, event) => total + (mutationRecordCount(event) ?? 0),
    0,
  );

export type MutationValuePreview = {
  shown: number;
  total: number;
  omitted: number;
};

export type MutationUpdate = { old: unknown; new: unknown };

export type MutationDisplaySection =
  | {
      variant: "rows";
      label: string;
      total: number;
      rows: unknown[];
      preview?: MutationValuePreview;
    }
  | {
      variant: "updates";
      label: string;
      total: number;
      updates: MutationUpdate[];
      preview?: MutationValuePreview;
    };

const truncateRows = <Value>(
  value: Value[],
): { rows: Value[]; preview?: MutationValuePreview } => {
  if (value.length <= mutationValuePreviewSize) return { rows: value };

  return {
    rows: value.slice(0, mutationValuePreviewSize),
    preview: {
      shown: mutationValuePreviewSize,
      total: value.length,
      omitted: value.length - mutationValuePreviewSize,
    },
  };
};

const rowId = (row: unknown): string | undefined =>
  typeof row === "object" &&
  row !== null &&
  typeof (row as { id?: unknown }).id === "string"
    ? (row as { id: string }).id
    : undefined;

const rowsSection = (
  label: string,
  value: unknown[],
): MutationDisplaySection => {
  const { rows, preview } = truncateRows(value);
  return { variant: "rows", label, total: value.length, rows, preview };
};

// Turns a raw mutation event into the few sections worth reading: what was
// inserted, what was deleted, and — for updates — old vs. new values. Avoids
// the raw event dump where `rows`/`newValue` share a reference and serialize
// as `[Circular]`.
export const getMutationDisplay = (
  event: MutationEvent,
): MutationDisplaySection[] => {
  if (event.kind === "delete") {
    return [rowsSection("Deleted", event.oldValue ?? event.ids ?? [])];
  }

  if (event.kind === "insert") {
    return [rowsSection("Inserted", event.newValue ?? event.rows ?? [])];
  }

  // upsert
  const newRows = event.newValue ?? event.rows ?? [];

  // While the event is still running we don't have prior values yet.
  if (event.oldValue === undefined) {
    return [rowsSection("Upserted", newRows)];
  }

  const oldById = new Map<string, unknown>();
  for (const old of event.oldValue) {
    const id = rowId(old);
    if (id !== undefined) oldById.set(id, old);
  }

  const updates: MutationUpdate[] = [];
  const inserts: unknown[] = [];
  for (const next of newRows) {
    const id = rowId(next);
    const prev = id !== undefined ? oldById.get(id) : undefined;
    if (prev !== undefined) updates.push({ old: prev, new: next });
    else inserts.push(next);
  }

  const sections: MutationDisplaySection[] = [];
  if (updates.length > 0) {
    const { rows, preview } = truncateRows(updates);
    sections.push({
      variant: "updates",
      label: "Updated",
      total: updates.length,
      updates: rows,
      preview,
    });
  }
  if (inserts.length > 0) {
    sections.push(rowsSection("Inserted", inserts));
  }
  if (sections.length === 0) {
    sections.push(rowsSection("Upserted", newRows));
  }
  return sections;
};
