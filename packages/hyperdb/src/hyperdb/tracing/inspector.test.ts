import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DB, execAsync } from "../db";
import {
  createAction,
  dispatchMaybeAsync,
  insert,
  upsert,
} from "../commands/action/builders";
import { selectFrom } from "../commands/selector/builder";
import { BptreeInmemDriver } from "../drivers/inmemory/bptree-inmem-driver";
import { HybridDB } from "../runtime/hybrid-db";
import { SubscribableDB } from "../runtime/subscribable-db";
import { defineTable } from "../schema/table";
import { v } from "../schema/values";
import { createSqlJsAsyncDriver } from "../test-utils/sql-js-driver";
import { createTraceInspector, exposeHyperDBTraces } from "./inspector";
import { createTraceFrameMeta } from "../core/tracer";
import { endTraceSuccess, HyperDBTraceStore } from "./store";

const notesTable = defineTable("inspectorNotes", {
  id: v.string(),
  title: v.string(),
}).index("byIds", ["id"]);

const action = createAction();

const renameNote = action({
  name: "renameNote",
  args: { id: v.string(), title: v.string() },
  *handler({ id, title }) {
    const note = yield* selectFrom(notesTable, "byId")
      .where((q) => q.eq("id", id))
      .first();
    if (note) yield* upsert(notesTable, [{ ...note, title }]);
  },
});

const putNote = action({
  name: "putNote",
  args: { id: v.string(), title: v.string() },
  *handler({ id, title }) {
    yield* upsert(notesTable, [{ id, title }]);
  },
});

const addNote = action({
  name: "addNote",
  args: { id: v.string() },
  *handler({ id }) {
    yield* insert(notesTable, [{ id, title: id }]);
  },
});

let store: HyperDBTraceStore;
let stopRecording: () => void;

beforeEach(() => {
  store = new HyperDBTraceStore();
  stopRecording = createTraceInspector(store).record();
});

afterEach(() => stopRecording());

const createHybrid = async ({ preload }: { preload: boolean }) => {
  const primary = new DB(await createSqlJsAsyncDriver(), { tracer: store });
  const cache = new DB(new BptreeInmemDriver(), { tracer: store });
  await execAsync(primary.loadTables([notesTable]));
  await execAsync(primary.insert(notesTable, [{ id: "n1", title: "Old" }]));
  const db = new SubscribableDB(new HybridDB(primary, cache));
  await execAsync(db.loadTables([notesTable]));
  if (preload) {
    await execAsync(
      db.preloadTables([{ table: notesTable, scanIndex: "byIds" }]),
    );
  }
  store.clear();
  return db;
};

const traces = (name: string) => createTraceInspector(store).traces({ name });

describe("trace inspector", () => {
  it("reports an action served by the cache as sync", async () => {
    const db = await createHybrid({ preload: true });

    const result = dispatchMaybeAsync(
      db,
      renameNote({ id: "n1", title: "New" }),
    );

    expect(result).not.toBeInstanceOf(Promise);
    expect(traces("renameNote")).toEqual([
      expect.objectContaining({
        kind: "action",
        status: "success",
        sync: true,
        inMem: true,
        persistSelects: [],
      }),
    ]);
    expect(traces("renameNote")[0]?.awaited).toBeUndefined();
  });

  it("names the select that read storage", async () => {
    const db = await createHybrid({ preload: false });

    await dispatchMaybeAsync(db, renameNote({ id: "n1", title: "New" }));

    expect(traces("renameNote")).toEqual([
      expect.objectContaining({
        sync: false,
        inMem: false,
        awaited: { op: "select", tableName: "inspectorNotes", index: "byId" },
        persistSelects: [{ tableName: "inspectorNotes", index: "byId" }],
      }),
    ]);
  });

  it("catches a write that read its old row from storage", async () => {
    const db = await createHybrid({ preload: false });

    await dispatchMaybeAsync(db, putNote({ id: "n1", title: "New" }));

    expect(traces("putNote")).toEqual([
      expect.objectContaining({
        sync: false,
        inMem: true,
        awaited: { op: "upsert", tableName: "inspectorNotes" },
      }),
    ]);
  });

  it("reports waiting for another transaction", async () => {
    const db = await createHybrid({ preload: true });
    const tx = await execAsync(db.beginTx());

    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    try {
      const pending = dispatchMaybeAsync(db, addNote({ id: "n2" }));
      clock.mockReturnValue(200);
      await execAsync(tx.commit());
      await pending;
    } finally {
      clock.mockRestore();
    }

    expect(traces("addNote")).toEqual([
      expect.objectContaining({
        sync: false,
        awaited: { op: "begin" },
        startedAt: 100,
        durationMs: 100,
      }),
    ]);
  });

  it("filters to traces that were not in memory", async () => {
    const db = await createHybrid({ preload: false });

    await dispatchMaybeAsync(db, renameNote({ id: "n1", title: "New" }));
    await dispatchMaybeAsync(db, renameNote({ id: "n1", title: "Newer" }));

    const inspector = createTraceInspector(store);
    expect(
      inspector.traces({ name: "renameNote", dir: "asc" }).map((t) => t.sync),
    ).toEqual([false, true]);
    expect(inspector.traces({ name: "renameNote", notInMem: true })).toEqual([
      expect.objectContaining({ sync: false }),
    ]);
  });

  it("shows a trace's queries, mutations and call tree", async () => {
    const db = await createHybrid({ preload: true });

    await dispatchMaybeAsync(db, renameNote({ id: "n1", title: "New" }));

    const inspector = createTraceInspector(store);
    const [summary] = inspector.traces({ name: "renameNote" });
    const detail = inspector.trace(summary!.id, { rows: true });

    expect(detail).toMatchObject({
      arg: { id: "n1", title: "New" },
      queries: [
        {
          query: "SELECT byId\nFROM inspectorNotes\nWHERE id = 'n1'\nLIMIT 1;",
          source: "in-mem",
          resultCount: 1,
          rows: [{ id: "n1", title: "Old" }],
        },
      ],
      mutations: [
        {
          kind: "upsert",
          tableName: "inspectorNotes",
          count: 1,
          sections: [
            {
              variant: "updates",
              updates: [
                {
                  old: { id: "n1", title: "Old" },
                  new: { id: "n1", title: "New" },
                },
              ],
            },
          ],
        },
      ],
    });
    expect(
      detail?.callTree.split("\n").map((line) => line.replace(/ +\S+ms/, "")),
    ).toEqual([
      "@renameNote",
      "  select inspectorNotes.byId  1 row  in-mem",
      "  upsert inspectorNotes  1 row",
    ]);
  });

  it("preserves shared arguments and marks cycles", () => {
    const shared = { value: 1 };
    const arg = { left: shared, right: shared, self: {} };
    arg.self = arg;
    const context = store.startRootTrace(
      createTraceFrameMeta("action", "sharedArgs", arg),
    )!;
    endTraceSuccess(context);

    const inspector = createTraceInspector(store);
    expect(inspector.trace(context.trace.id)?.arg).toEqual({
      left: shared,
      right: shared,
      self: "[Circular]",
    });
  });

  it("lists DBs with their trace counts", async () => {
    const db = await createHybrid({ preload: true });

    await dispatchMaybeAsync(db, addNote({ id: "n2" }));

    expect(createTraceInspector(store).dbs()).toContainEqual(
      expect.objectContaining({ id: db.getId(), traceCount: 1 }),
    );
  });

  it("keeps only the newest maxTraces while recording", async () => {
    const db = await createHybrid({ preload: true });
    createTraceInspector(store).record({ maxTraces: 2 })();

    for (const id of ["n2", "n3", "n4"]) {
      await dispatchMaybeAsync(db, addNote({ id }));
    }

    const inspector = createTraceInspector(store);
    expect(
      inspector
        .traces({ dir: "asc" })
        .map((trace) => inspector.trace(trace.id)?.arg),
    ).toEqual([{ id: "n3" }, { id: "n4" }]);
  });

  it("exposes the inspector on globalThis", async () => {
    const inspector = exposeHyperDBTraces({ store });
    const db = await createHybrid({ preload: true });

    await dispatchMaybeAsync(db, addNote({ id: "n2" }));

    expect(
      (globalThis as { __hyperdbTraces?: typeof inspector }).__hyperdbTraces,
    ).toBe(inspector);
    expect(inspector.help()).toContain("trace(id");
    expect(inspector.traces({ name: "addNote" })).toHaveLength(1);
    inspector.clear();
    expect(inspector.traces()).toEqual([]);
  });
});
