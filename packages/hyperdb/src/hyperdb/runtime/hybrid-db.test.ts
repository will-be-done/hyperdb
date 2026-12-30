import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DB } from "./db";
import {
  HybridDB,
  HybridDBCrashedError,
  type HybridDBDebugEvent,
} from "./hybrid-db";
import { SubscribableDB } from "./subscribable-db";
import { AsyncDB } from "../test-utils/async-db";
import { BptreeInmemDriver } from "../drivers/inmemory/bptree-inmem-driver";
import { defineTable } from "../schema/table";
import { v } from "../schema/values";
import { defineAnnotation } from "../schema/annotations";
import {
  createSelector,
  getSubscribableHybridCacheDB,
  createCachedSelectorStoreSync,
  preloadSelectorAsync,
  runCachedSelectorMaybeAsync,
  selectSync,
  selectAsync,
} from "../commands/selector/selector";
import { selectFrom } from "../commands/selector/builder";
import { unwrap } from "../commands/async";
import { execAsync, execSync } from "../core/executor";
import { HybridPersistenceQueue } from "./hybrid-persistence";
import { asyncDispatch, upsert } from "../commands/action/builders";
import {
  hyperDBTraceStore,
  traceRootsRuntimeTable,
  type RootTrace,
  type SelectScanSource,
} from "../tracing";

type Task = {
  id: string;
  title: string;
  value: number;
  projectId: string;
  slug: string;
};

const tasksTable = defineTable("hybridTasks", {
  id: v.string(),
  title: v.string(),
  value: v.number(),
  projectId: v.string(),
  slug: v.string(),
})
  .index("byValue", ["value"])
  .index("byIds", ["id"])
  .index("byTitle", ["title"], { type: "hash" })
  .index("bySlug", ["slug"], { type: "uniqhash" })
  .index("byProjectValue", ["projectId", "value"])
  .index("byProjectId", ["projectId", "id"]);

const createTask = (value: number, title = `Task ${value}`): Task => ({
  id: String(value).padStart(3, "0"),
  title,
  value,
  projectId: value <= 3 ? "a" : "b",
  slug: `task-${value}`,
});

const createDBs = async (
  hybridOptions?: ConstructorParameters<typeof HybridDB>[2],
) => {
  const primary = new DB(new BptreeInmemDriver());
  const cache = new DB(new BptreeInmemDriver());
  const primaryScanSpy = vi.spyOn(primary, "intervalScan");
  const cacheScanSpy = vi.spyOn(cache, "intervalScan");
  const hybrid = new HybridDB(primary, cache, hybridOptions);
  const db = new AsyncDB(hybrid);

  await db.loadTables([tasksTable]);

  return { db, hybrid, primary, cache, primaryScanSpy, cacheScanSpy };
};

const deferred = () => {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
};

const waitOneTurn = () => new Promise((resolve) => setTimeout(resolve, 0));

const selector = createSelector();

const committedTraces = selector({
  name: "committedTraces",
  args: { limit: v.number() },
  *handler({ limit }) {
    const rows = yield* selectFrom(traceRootsRuntimeTable, "byCreatedSeq")
      .order("desc")
      .limit(limit);
    return rows;
  },
});

const selectCommittedTraces = (limit = 20): RootTrace[] =>
  hyperDBTraceStore.resolveTraceRows(
    selectSync(hyperDBTraceStore.getDB(), {
      selector: committedTraces,
      args: { limit },
    }),
  );

let deactivateTraceStore: (() => void) | undefined;

const lastSelectSource = (): SelectScanSource | undefined => {
  hyperDBTraceStore.flushTraceCommits();
  return selectCommittedTraces()[0]?.commandEvents[0]?.source;
};

const selectByValue = selector({
  name: "selectByValue",
  args: {
    minValue: v.number(),
    maxValue: v.optional(v.number()),
    limit: v.optional(v.number()),
  },
  *handler({ minValue, maxValue, limit }) {
    let query = selectFrom(tasksTable, "byValue").where((q) => {
      const minQuery = q.gte("value", minValue);
      return maxValue === undefined
        ? minQuery
        : minQuery.lte("value", maxValue);
    });

    if (limit !== undefined) {
      query = query.limit(limit);
    }

    return yield* query;
  },
});

describe("HybridDB", () => {
  beforeEach(() => {
    deactivateTraceStore = hyperDBTraceStore.activate();
    hyperDBTraceStore.setMaxTraces(200);
    hyperDBTraceStore.clear();
  });

  afterEach(() => {
    hyperDBTraceStore.clear();
    deactivateTraceStore?.();
    deactivateTraceStore = undefined;
  });

  it("loads range misses from primary and serves repeated reads from cache", async () => {
    const { db, primary, primaryScanSpy, cacheScanSpy } = await createDBs();
    const tasks = [createTask(1), createTask(2), createTask(3)];
    await new AsyncDB(primary).insert(tasksTable, tasks);

    const first = await db.intervalScan(tasksTable, "byValue", [
      { gte: [{ col: "value", val: 1 }], lte: [{ col: "value", val: 3 }] },
    ]);
    expect(first).toEqual(tasks);
    expect(primaryScanSpy).toHaveBeenCalledTimes(1);

    primaryScanSpy.mockClear();
    cacheScanSpy.mockClear();

    const second = await db.intervalScan(tasksTable, "byValue", [
      { gte: [{ col: "value", val: 1 }], lte: [{ col: "value", val: 3 }] },
    ]);
    expect(second).toEqual(tasks);
    expect(primaryScanSpy).not.toHaveBeenCalled();
    expect(cacheScanSpy).toHaveBeenCalledTimes(1);
  });

  it("caches limited btree reads up to the unique returned row", async () => {
    const { db, primary, primaryScanSpy } = await createDBs();
    const tasks = Array.from({ length: 6 }, (_, index) =>
      createTask(index + 1),
    );
    await new AsyncDB(primary).insert(tasksTable, tasks);

    await expect(
      db.intervalScan(
        tasksTable,
        "byValue",
        [{ gte: [{ col: "value", val: 1 }] }],
        { limit: 2 },
      ),
    ).resolves.toEqual(tasks.slice(0, 2));
    expect(primaryScanSpy).toHaveBeenCalledTimes(1);

    primaryScanSpy.mockClear();
    await expect(
      db.intervalScan(
        tasksTable,
        "byValue",
        [{ gte: [{ col: "value", val: 1 }] }],
        { limit: 2 },
      ),
    ).resolves.toEqual(tasks.slice(0, 2));
    expect(primaryScanSpy).not.toHaveBeenCalled();

    await expect(
      db.intervalScan(tasksTable, "byValue", [
        { gte: [{ col: "value", val: 3 }], lte: [{ col: "value", val: 3 }] },
      ]),
    ).resolves.toEqual([tasks[2]]);
    expect(primaryScanSpy).toHaveBeenCalledTimes(1);
  });

  it("records persist for the first traced HybridDB scan", async () => {
    const { hybrid, primary } = await createDBs();
    const tasks = [createTask(1), createTask(2), createTask(3)];
    await new AsyncDB(primary).insert(tasksTable, tasks);

    await expect(
      selectAsync(hybrid, {
        selector: selectByValue,
        args: { minValue: 1, maxValue: 3 },
      }),
    ).resolves.toEqual(tasks);

    expect(lastSelectSource()).toBe("persist");
  });

  it("records in-mem for repeated traced HybridDB scans served from cache", async () => {
    const { hybrid, primary } = await createDBs();
    const tasks = [createTask(1), createTask(2), createTask(3)];
    await new AsyncDB(primary).insert(tasksTable, tasks);

    await selectAsync(hybrid, {
      selector: selectByValue,
      args: { minValue: 1, maxValue: 3 },
    });
    hyperDBTraceStore.clear();

    await expect(
      selectAsync(hybrid, {
        selector: selectByValue,
        args: { minValue: 1, maxValue: 3 },
      }),
    ).resolves.toEqual(tasks);

    expect(lastSelectSource()).toBe("in-mem");
  });

  it("makes HybridDB selector results available to direct in-memory cache reads", async () => {
    const { hybrid, primary, cache, primaryScanSpy } = await createDBs();
    const tasks = [createTask(1), createTask(2), createTask(3)];
    await new AsyncDB(primary).insert(tasksTable, tasks);

    await expect(
      selectAsync(hybrid, {
        selector: selectByValue,
        args: { minValue: 1, maxValue: 3 },
      }),
    ).resolves.toEqual(tasks);
    expect(lastSelectSource()).toBe("persist");

    primaryScanSpy.mockClear();

    expect(
      selectSync(cache, {
        selector: selectByValue,
        args: { minValue: 1, maxValue: 3 },
      }),
    ).toEqual(tasks);
    expect(primaryScanSpy).not.toHaveBeenCalled();
  });

  it("records HybridDB root selector reuse as cached", async () => {
    const { hybrid, primary } = await createDBs();
    const db = new SubscribableDB(hybrid);
    const tasks = [createTask(1), createTask(2), createTask(3)];
    await new AsyncDB(primary).insert(tasksTable, tasks);
    const selector = createSelector();
    const projectTasks = selector({
      name: "cachedHybridProjectTasks",
      args: { projectId: v.string() },
      handler: function* cachedHybridProjectTasks({ projectId }) {
        return yield* selectFrom(tasksTable, "byProjectValue")
          .where((q) => q.eq("projectId", projectId))
          .order("asc");
      },
    });

    await expect(
      Promise.resolve(
        runCachedSelectorMaybeAsync(db, {
          selector: projectTasks,
          args: { projectId: "a" },
        }),
      ),
    ).resolves.toEqual(tasks);
    hyperDBTraceStore.clear();

    await expect(
      Promise.resolve(
        runCachedSelectorMaybeAsync(db, {
          selector: projectTasks,
          args: { projectId: "a" },
        }),
      ),
    ).resolves.toEqual(tasks);

    hyperDBTraceStore.flushTraceCommits();
    const trace = selectCommittedTraces()[0]!;
    expect(trace.name).toBe("cachedHybridProjectTasks");
    expect(trace.frames[0]?.cached).toBe(true);
  });

  it("primes the in-memory selector cache when preloading a HybridDB selector", async () => {
    const { hybrid, primary } = await createDBs();
    const db = new SubscribableDB(hybrid);
    const tasks = [createTask(1), createTask(2), createTask(3)];
    await new AsyncDB(primary).insert(tasksTable, tasks);
    const selector = createSelector();
    let runCount = 0;
    const projectTasks = selector({
      name: "preloadedHybridProjectTasks",
      args: { projectId: v.string() },
      handler: function* preloadedHybridProjectTasks({ projectId }) {
        runCount++;
        return yield* selectFrom(tasksTable, "byProjectValue")
          .where((q) => q.eq("projectId", projectId))
          .order("asc");
      },
    });

    await expect(
      preloadSelectorAsync(db, {
        selector: projectTasks,
        args: { projectId: "a" },
      }),
    ).resolves.toEqual(tasks);
    expect(runCount).toBe(1);

    const cacheDB = getSubscribableHybridCacheDB(db);
    expect(cacheDB).toBeDefined();
    const cached = createCachedSelectorStoreSync(cacheDB!, {
      selector: projectTasks,
      args: {
        projectId: "a",
      },
    });

    expect(cached.getSnapshot()).toEqual(tasks);
    expect(runCount).toBe(1);
  });

  it("reuses HybridDB root selector cache on repeated selector preloads", async () => {
    const { hybrid, primary } = await createDBs();
    const db = new SubscribableDB(hybrid);
    const tasks = [createTask(1), createTask(2), createTask(3)];
    await new AsyncDB(primary).insert(tasksTable, tasks);
    const selector = createSelector();
    let runCount = 0;
    const projectTasks = selector({
      name: "reusedPreloadedHybridProjectTasks",
      args: { projectId: v.string() },
      handler: function* reusedPreloadedHybridProjectTasks({ projectId }) {
        runCount++;
        return yield* selectFrom(tasksTable, "byProjectValue")
          .where((q) => q.eq("projectId", projectId))
          .order("asc");
      },
    });

    await expect(
      preloadSelectorAsync(db, {
        selector: projectTasks,
        args: { projectId: "a" },
      }),
    ).resolves.toEqual(tasks);
    expect(runCount).toBe(1);

    await expect(
      preloadSelectorAsync(db, {
        selector: projectTasks,
        args: { projectId: "a" },
      }),
    ).resolves.toEqual(tasks);

    expect(runCount).toBe(1);
  });

  it("preloads whole tables and serves other indexes from cache", async () => {
    const { db, hybrid, primary, primaryScanSpy } = await createDBs();
    const subscribable = new SubscribableDB(hybrid);
    const tasks = [
      createTask(1, "same"),
      createTask(2, "same"),
      createTask(3, "other"),
      createTask(4, "other"),
    ];
    await new AsyncDB(primary).insert(tasksTable, tasks);

    await execAsync(
      subscribable.preloadTables([{ table: tasksTable, scanIndex: "byIds" }]),
    );
    expect(primaryScanSpy).toHaveBeenCalledTimes(1);

    primaryScanSpy.mockClear();
    await expect(
      db.intervalScan(tasksTable, "byProjectValue", [
        { eq: [{ col: "projectId", val: "a" }] },
      ]),
    ).resolves.toEqual(tasks.slice(0, 3));
    await expect(
      db.intervalScan(tasksTable, "byTitle", [
        { eq: [{ col: "title", val: "same" }] },
      ]),
    ).resolves.toEqual(tasks.slice(0, 2));
    expect(primaryScanSpy).not.toHaveBeenCalled();
  });

  it("answers lookups of IDs outside the preloaded set without the primary", async () => {
    const { db, hybrid, primary, primaryScanSpy } = await createDBs();
    const subscribable = new SubscribableDB(hybrid);
    const stored = createTask(1);
    await new AsyncDB(primary).insert(tasksTable, [stored]);

    await execAsync(subscribable.preloadIds([tasksTable]));
    primaryScanSpy.mockClear();
    const byId = (id: string) =>
      db.intervalScan(tasksTable, "byId", [{ eq: [{ col: "id", val: id }] }]);

    await expect(byId("missing")).resolves.toEqual([]);
    expect(primaryScanSpy).not.toHaveBeenCalled();

    await expect(byId(stored.id)).resolves.toEqual([stored]);
    expect(primaryScanSpy).toHaveBeenCalledTimes(1);

    const created = createTask(2);
    await db.insert(tasksTable, [created]);
    primaryScanSpy.mockClear();
    await expect(byId(created.id)).resolves.toEqual([created]);
    expect(primaryScanSpy).not.toHaveBeenCalled();
  });

  it("answers index ranges without preloaded keys from the cache", async () => {
    const { db, hybrid, primary, primaryScanSpy } = await createDBs();
    const subscribable = new SubscribableDB(hybrid);
    const stored = [createTask(1), createTask(2), createTask(4)];
    await new AsyncDB(primary).insert(tasksTable, stored);

    await execAsync(
      subscribable.preloadIndexKeys([
        { table: tasksTable, indexes: ["byProjectValue"] },
      ]),
    );
    primaryScanSpy.mockClear();
    const byProject = (...projectIds: string[]) =>
      db.intervalScan(
        tasksTable,
        "byProjectValue",
        projectIds.map((projectId) => ({
          eq: [{ col: "projectId", val: projectId }],
        })),
      );

    await expect(byProject("c")).resolves.toEqual([]);
    await expect(
      db.intervalScan(tasksTable, "byProjectValue", [
        {
          eq: [{ col: "projectId", val: "a" }],
          gt: [{ col: "value", val: 2 }],
        },
      ]),
    ).resolves.toEqual([]);
    expect(primaryScanSpy).not.toHaveBeenCalled();

    await expect(byProject("a")).resolves.toEqual(stored.slice(0, 2));
    expect(primaryScanSpy).toHaveBeenCalledTimes(1);

    const created = { ...createTask(9), projectId: "c" };
    await db.insert(tasksTable, [created]);
    primaryScanSpy.mockClear();
    await expect(byProject("c", "a")).resolves.toEqual([
      ...stored.slice(0, 2),
      created,
    ]);
    expect(primaryScanSpy).not.toHaveBeenCalled();
  });

  it("uses preloaded index keys inside write transactions", async () => {
    const { hybrid, primary, primaryScanSpy } = await createDBs();
    await new AsyncDB(primary).insert(tasksTable, [createTask(1)]);
    await execAsync(
      hybrid.preloadIndexKeys([
        { table: tasksTable, indexes: ["byProjectValue"] },
      ]),
    );
    primaryScanSpy.mockClear();

    const tx = await execAsync(hybrid.beginTx());
    await expect(
      execAsync(
        tx.intervalScan(tasksTable, "byProjectValue", [
          { eq: [{ col: "projectId", val: "c" }] },
        ]),
      ),
    ).resolves.toEqual([]);
    await execAsync(tx.commit());
    expect(primaryScanSpy).not.toHaveBeenCalled();
  });

  it("reads a table once for the keys of several of its indexes", async () => {
    const { db, hybrid, primary, primaryScanSpy } = await createDBs();
    await new AsyncDB(primary).insert(tasksTable, [createTask(1)]);
    const scanAllSpy = vi.spyOn(primary, "scanAll");

    await execAsync(
      hybrid.preloadIndexKeys([
        { table: tasksTable, indexes: ["byProjectValue"] },
        { table: tasksTable, indexes: ["byValue"] },
      ]),
    );
    expect(scanAllSpy).toHaveBeenCalledTimes(1);

    primaryScanSpy.mockClear();
    await expect(
      db.intervalScan(tasksTable, "byValue", [
        { eq: [{ col: "value", val: 5 }] },
      ]),
    ).resolves.toEqual([]);
    expect(primaryScanSpy).not.toHaveBeenCalled();
  });

  it("preloads keys of btree indexes of cached tables only", async () => {
    const { hybrid } = await createDBs({ uncachedTables: [] });
    await expect(
      execAsync(
        hybrid.preloadIndexKeys([{ table: tasksTable, indexes: ["byTitle"] }]),
      ),
    ).rejects.toThrow("btree");

    const uncached = await createDBs({ uncachedTables: [tasksTable] });
    await expect(
      execAsync(
        uncached.hybrid.preloadIndexKeys([
          { table: tasksTable, indexes: ["byProjectValue"] },
        ]),
      ),
    ).rejects.toThrow("uncached");
  });

  it("refreshes cached rows from the primary and notifies subscribers", async () => {
    const { db, hybrid, primary, primaryScanSpy } = await createDBs();
    const subscribable = new SubscribableDB(hybrid);
    const [changed, removed, unchanged] = [
      createTask(1),
      createTask(2),
      createTask(3),
    ];
    await new AsyncDB(primary).insert(tasksTable, [
      changed,
      removed,
      unchanged,
    ]);
    await execAsync(
      subscribable.preloadTables([{ table: tasksTable, scanIndex: "byIds" }]),
    );

    // Another writer changes the primary behind this runtime's cache.
    const otherWriter = new AsyncDB(primary);
    const changedStored = { ...changed, title: "Changed elsewhere" };
    const added = createTask(4);
    await otherWriter.upsert(tasksTable, [changedStored, added]);
    await otherWriter.delete(tasksTable, [removed.id]);

    const notified: string[][] = [];
    subscribable.subscribe((ops) =>
      notified.push(
        ops.map(
          (op) =>
            `${op.type}:${op.type === "delete" ? op.oldValue.id : op.newValue.id}`,
        ),
      ),
    );
    primaryScanSpy.mockClear();
    const ops = await execAsync(
      subscribable.refresh([
        {
          table: tasksTable,
          ids: [changed.id, removed.id, unchanged.id, added.id, "missing"],
        },
      ]),
    );

    expect(ops).toEqual([
      {
        type: "upsert",
        table: tasksTable,
        oldValue: changed,
        newValue: changedStored,
      },
      { type: "delete", table: tasksTable, oldValue: removed },
      { type: "insert", table: tasksTable, newValue: added },
    ]);
    expect(notified).toEqual([
      [`upsert:${changed.id}`, `delete:${removed.id}`, `insert:${added.id}`],
    ]);
    expect(primaryScanSpy).toHaveBeenCalledTimes(1);

    primaryScanSpy.mockClear();
    await expect(
      db.intervalScan(tasksTable, "byId", [
        { eq: [{ col: "id", val: changed.id }] },
        { eq: [{ col: "id", val: removed.id }] },
        { eq: [{ col: "id", val: added.id }] },
        { eq: [{ col: "id", val: "missing" }] },
      ]),
    ).resolves.toEqual([changedStored, added]);
    expect(primaryScanSpy).not.toHaveBeenCalled();
  });

  it("refreshes a unique value that moved to another row", async () => {
    const { db, hybrid, primary } = await createDBs();
    const [first, second] = [createTask(1), createTask(2)];
    await new AsyncDB(primary).insert(tasksTable, [first, second]);
    await execAsync(
      hybrid.preloadTables([{ table: tasksTable, scanIndex: "byIds" }]),
    );

    const otherWriter = new AsyncDB(primary);
    await otherWriter.delete(tasksTable, [second.id]);
    const firstStored = { ...first, slug: second.slug };
    await otherWriter.upsert(tasksTable, [firstStored]);

    const ops = await execAsync(
      hybrid.refresh([
        { table: tasksTable, ids: [first.id] },
        { table: tasksTable, ids: [second.id, first.id] },
      ]),
    );

    expect(ops).toEqual([
      {
        type: "upsert",
        table: tasksTable,
        oldValue: first,
        newValue: firstStored,
      },
      { type: "delete", table: tasksTable, oldValue: second },
    ]);
    await expect(db.intervalScan(tasksTable, "byIds", [{}])).resolves.toEqual([
      firstStored,
    ]);
  });

  it("finds the new owner of a unique value a refreshed row gave up", async () => {
    const { db, hybrid, primary, primaryScanSpy } = await createDBs();
    const task = createTask(1);
    await new AsyncDB(primary).insert(tasksTable, [task]);
    const bySlug = (slug: string) =>
      db.intervalScan(tasksTable, "bySlug", [
        { eq: [{ col: "slug", val: slug }] },
      ]);
    await expect(bySlug(task.slug)).resolves.toEqual([task]);

    const otherWriter = new AsyncDB(primary);
    const moved = { ...task, slug: "moved" };
    const owner = { ...createTask(2), slug: task.slug };
    await otherWriter.upsert(tasksTable, [moved]);
    await otherWriter.insert(tasksTable, [owner]);

    await execAsync(hybrid.refresh([{ table: tasksTable, ids: [task.id] }]));

    primaryScanSpy.mockClear();
    await expect(bySlug(task.slug)).resolves.toEqual([owner]);
    expect(primaryScanSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps a write still persisting when its row is refreshed", async () => {
    const { db, hybrid, primary } = await createDBs();
    const subscribable = new SubscribableDB(hybrid);
    const task = createTask(1);
    await new AsyncDB(primary).insert(tasksTable, [task]);
    await execAsync(
      subscribable.preloadTables([{ table: tasksTable, scanIndex: "byIds" }]),
    );
    await new AsyncDB(primary).upsert(tasksTable, [
      { ...task, title: "Other writer" },
    ]);

    const persistCommitStarted = deferred();
    const resumePersistCommit = deferred();
    const originalBeginTx = primary.beginTx.bind(primary);
    vi.spyOn(primary, "beginTx").mockImplementation(function* (mode) {
      const tx = yield* originalBeginTx(mode);
      if (mode === "readwrite" || mode === undefined) {
        const originalCommit = tx.commit.bind(tx);
        vi.spyOn(tx, "commit").mockImplementation(function* () {
          persistCommitStarted.resolve();
          yield* unwrap(resumePersistCommit.promise);
          return yield* originalCommit();
        });
      }
      return tx;
    });
    const local = { ...task, title: "Local" };
    const tx = await db.beginTx();
    await tx.upsert(tasksTable, [local]);
    await tx.commit();
    await persistCommitStarted.promise;

    await expect(
      execAsync(subscribable.refresh([{ table: tasksTable, ids: [task.id] }])),
    ).resolves.toEqual([]);
    await expect(
      db.intervalScan(tasksTable, "byId", [
        { eq: [{ col: "id", val: task.id }] },
      ]),
    ).resolves.toEqual([local]);
    resumePersistCommit.resolve();
    await execAsync(hybrid.waitForPersistence());
  });

  it("preloads in pages and runs queued work between them", async () => {
    const { db, hybrid, primary, primaryScanSpy } = await createDBs();
    const tasks = [1, 2, 3, 4, 5].map((value) => createTask(value));
    await new AsyncDB(primary).insert(tasksTable, tasks);

    const firstPageStarted = deferred();
    const resumeFirstPage = deferred();
    const originalPrimaryScan = DB.prototype.intervalScan.bind(primary);
    primaryScanSpy.mockImplementation(
      function* (table, indexName, clauses, selectOptions) {
        if (primaryScanSpy.mock.calls.length === 1) {
          firstPageStarted.resolve();
          yield* unwrap(resumeFirstPage.promise);
        }
        return yield* originalPrimaryScan(
          table,
          indexName,
          clauses,
          selectOptions,
        );
      },
    );

    let preloaded = false;
    const preload = execAsync(
      hybrid.preloadTables([
        { table: tasksTable, scanIndex: "byIds", pageSize: 2 },
      ]),
    ).then(() => {
      preloaded = true;
    });
    await firstPageStarted.promise;

    const txPromise = db.beginTx();
    resumeFirstPage.resolve();
    const tx = await txPromise;
    expect(preloaded).toBe(false);
    await tx.rollback();
    await preload;

    expect(primaryScanSpy).toHaveBeenCalledTimes(3);
    primaryScanSpy.mockClear();
    await expect(
      db.intervalScan(tasksTable, "byProjectValue", [
        { eq: [{ col: "projectId", val: "b" }] },
      ]),
    ).resolves.toEqual(tasks.slice(3));
    expect(primaryScanSpy).not.toHaveBeenCalled();
  });

  it("keeps writes still persisting when a page loads their rows", async () => {
    const { db, hybrid, primary } = await createDBs();
    const tasks = [1, 2, 3, 4].map((value) => createTask(value));
    await db.insert(tasksTable, tasks);

    const persistCommitStarted = deferred();
    const resumePersistCommit = deferred();
    const originalBeginTx = primary.beginTx.bind(primary);
    vi.spyOn(primary, "beginTx").mockImplementation(function* (mode) {
      const tx = yield* originalBeginTx(mode);
      if (mode === "readwrite" || mode === undefined) {
        const originalCommit = tx.commit.bind(tx);
        vi.spyOn(tx, "commit").mockImplementation(function* () {
          persistCommitStarted.resolve();
          yield* unwrap(resumePersistCommit.promise);
          return yield* originalCommit();
        });
      }
      return tx;
    });

    const updated = { ...tasks[2]!, title: "updated" };
    const tx = await db.beginTx();
    await tx.upsert(tasksTable, [updated]);
    await tx.delete(tasksTable, [tasks[3]!.id]);
    await tx.commit();
    await persistCommitStarted.promise;

    await execAsync(
      hybrid.preloadTables([
        { table: tasksTable, scanIndex: "byIds", pageSize: 2 },
      ]),
    );

    await expect(
      db.intervalScan(tasksTable, "byProjectValue", [
        { gte: [{ col: "projectId", val: "a" }] },
      ]),
    ).resolves.toEqual([tasks[0], tasks[1], updated]);
    resumePersistCommit.resolve();
  });

  it("pages through a composite scan index", async () => {
    const { db, hybrid, primary, primaryScanSpy } = await createDBs();
    const tasks = [1, 2, 3, 4, 5].map((value) => createTask(value));
    await new AsyncDB(primary).insert(tasksTable, tasks);

    await execAsync(
      hybrid.preloadTables([
        { table: tasksTable, scanIndex: "byProjectId", pageSize: 2 },
      ]),
    );
    // One range per read, so a driver can stop each read at the page size.
    for (const [, , clauses, selectOptions] of primaryScanSpy.mock.calls) {
      expect(clauses).toHaveLength(1);
      expect(selectOptions?.limit).toBeLessThanOrEqual(2);
    }

    primaryScanSpy.mockClear();
    await expect(db.intervalScan(tasksTable, "byIds", [{}])).resolves.toEqual(
      tasks,
    );
    expect(primaryScanSpy).not.toHaveBeenCalled();
  });

  it("requires a paged preload scan index to end with id", async () => {
    const { hybrid } = await createDBs();

    await expect(
      execAsync(
        hybrid.preloadTables([
          { table: tasksTable, scanIndex: "byValue", pageSize: 2 },
        ]),
      ),
    ).rejects.toThrow(
      "HybridDB paged preload scan index must end with the id column: byValue for table: hybridTasks",
    );
  });

  it("requires a btree scan index for whole-table preloads", async () => {
    const { hybrid } = await createDBs();

    await expect(
      execAsync(
        hybrid.preloadTables([{ table: tasksTable, scanIndex: "byId" }]),
      ),
    ).rejects.toThrow(
      "HybridDB preload scan index must be a btree index: byId for table: hybridTasks",
    );
  });

  it("throws for preloadTables inside HybridDB transactions", async () => {
    const { hybrid } = await createDBs();
    const writeTx = await execAsync(hybrid.beginTx());
    try {
      await expect(
        execAsync(
          writeTx.preloadTables([{ table: tasksTable, scanIndex: "byIds" }]),
        ),
      ).rejects.toThrow(
        "preloadTables is not supported inside HybridDB transactions",
      );
    } finally {
      await execAsync(writeTx.rollback());
    }

    const readonlyTx = await execAsync(hybrid.beginTx("readonly"));
    try {
      await expect(
        execAsync(
          readonlyTx.preloadTables([{ table: tasksTable, scanIndex: "byIds" }]),
        ),
      ).rejects.toThrow(
        "preloadTables is not supported inside HybridDB transactions",
      );
    } finally {
      await execAsync(readonlyTx.rollback());
    }

    const subscribable = new SubscribableDB(hybrid);
    const subscribableTx = await execAsync(subscribable.beginTx());
    try {
      await expect(
        execAsync(
          subscribableTx.preloadTables([
            { table: tasksTable, scanIndex: "byIds" },
          ]),
        ),
      ).rejects.toThrow(
        "preloadTables is not supported inside HybridDB transactions",
      );
    } finally {
      await execAsync(subscribableTx.rollback());
    }
  });

  it("allows direct cache selector reads while a HybridDB write transaction is active", async () => {
    const { db, cache } = await createDBs();
    const original = createTask(1);
    const updated = { ...original, value: 2, title: "updated" };
    await db.insert(tasksTable, [original]);

    const tx = await db.beginTx();
    await tx.upsert(tasksTable, [updated]);

    expect(
      selectSync(cache, {
        selector: selectByValue,
        args: { minValue: 1, maxValue: 1 },
      }),
    ).toEqual([original]);
    expect(
      selectSync(cache, {
        selector: selectByValue,
        args: { minValue: 2, maxValue: 2 },
      }),
    ).toEqual([]);
    await expect(
      tx.intervalScan(tasksTable, "byValue", [
        { eq: [{ col: "value", val: 2 }] },
      ]),
    ).resolves.toEqual([updated]);

    await tx.commit();

    expect(
      selectSync(cache, {
        selector: selectByValue,
        args: { minValue: 1, maxValue: 1 },
      }),
    ).toEqual([]);
    expect(
      selectSync(cache, {
        selector: selectByValue,
        args: { minValue: 2, maxValue: 2 },
      }),
    ).toEqual([updated]);
  });

  it("commits cache writes before persistence and blocks intersecting uncached reads", async () => {
    const debugEvents: HybridDBDebugEvent[] = [];
    const { db, primary, cache } = await createDBs({
      debug: (event) => debugEvents.push(event),
    });
    const original = createTask(1);
    const updated = { ...original, value: 2, title: "updated" };
    await db.insert(tasksTable, [original]);

    await expect(
      db.intervalScan(tasksTable, "byValue", [
        { eq: [{ col: "value", val: 1 }] },
      ]),
    ).resolves.toEqual([original]);

    const persistCommitStarted = deferred();
    const resumePersistCommit = deferred();
    const originalBeginTx = primary.beginTx.bind(primary);
    vi.spyOn(primary, "beginTx").mockImplementation(function* (mode) {
      const tx = yield* originalBeginTx(mode);
      if (mode === "readwrite" || mode === undefined) {
        const originalCommit = tx.commit.bind(tx);
        vi.spyOn(tx, "commit").mockImplementation(function* () {
          persistCommitStarted.resolve();
          yield* unwrap(resumePersistCommit.promise);
          return yield* originalCommit();
        });
      }
      return tx;
    });

    const tx = await db.beginTx();
    await tx.upsert(tasksTable, [updated]);
    await tx.commit();
    await waitOneTurn();
    await expect(persistCommitStarted.promise).resolves.toBeUndefined();

    expect(
      selectSync(cache, {
        selector: selectByValue,
        args: { minValue: 1, maxValue: 1 },
      }),
    ).toEqual([]);
    expect(
      selectSync(cache, {
        selector: selectByValue,
        args: { minValue: 2, maxValue: 2 },
      }),
    ).toEqual([updated]);
    await expect(
      db.intervalScan(tasksTable, "byValue", [
        { eq: [{ col: "value", val: 1 }] },
      ]),
    ).resolves.toEqual([]);

    let uncachedReadResolved = false;
    const uncachedRead = db
      .intervalScan(tasksTable, "byValue", [{ eq: [{ col: "value", val: 2 }] }])
      .then((rows) => {
        uncachedReadResolved = true;
        return rows;
      });
    await waitOneTurn();
    expect(uncachedReadResolved).toBe(false);
    expect(
      debugEvents.filter((event) => event.type === "pending-persistence-wait"),
    ).toEqual([
      {
        type: "pending-persistence-wait",
        tableName: tasksTable.tableName,
        indexName: "byValue",
        clauses: [{ eq: [{ col: "value", val: 2 }] }],
        selectOptions: undefined,
        reasons: [
          {
            batchId: 1,
            tableName: tasksTable.tableName,
            rowId: updated.id,
            oldValueKnown: true,
            oldValueMatches: false,
            newValueMatches: true,
          },
        ],
      },
    ]);
    expect(debugEvents.some((event) => event.type === "persistent-scan")).toBe(
      true,
    );

    resumePersistCommit.resolve();
    await expect(uncachedRead).resolves.toEqual([updated]);
  });

  it("serves exact id lookups from cache while persistence is pending", async () => {
    const debugEvents: HybridDBDebugEvent[] = [];
    const { db, primary } = await createDBs({
      debug: (event) => debugEvents.push(event),
    });
    const original = createTask(1);
    const updated = { ...original, value: 2, title: "updated" };
    await db.insert(tasksTable, [original]);

    const persistCommitStarted = deferred();
    const resumePersistCommit = deferred();
    const originalBeginTx = primary.beginTx.bind(primary);
    vi.spyOn(primary, "beginTx").mockImplementation(function* (mode) {
      const tx = yield* originalBeginTx(mode);
      if (mode === "readwrite" || mode === undefined) {
        const originalCommit = tx.commit.bind(tx);
        vi.spyOn(tx, "commit").mockImplementation(function* () {
          persistCommitStarted.resolve();
          yield* unwrap(resumePersistCommit.promise);
          return yield* originalCommit();
        });
      }
      return tx;
    });

    const tx = await db.beginTx();
    await tx.upsert(tasksTable, [updated]);
    await tx.commit();
    await waitOneTurn();
    await expect(persistCommitStarted.promise).resolves.toBeUndefined();

    await expect(
      db.intervalScan(tasksTable, "byId", [
        { eq: [{ col: "id", val: updated.id }] },
      ]),
    ).resolves.toEqual([updated]);
    expect(debugEvents).toEqual([]);

    resumePersistCommit.resolve();
  });

  it("serves deleted id lookups from cache but waits for unknown unique values", async () => {
    const debugEvents: HybridDBDebugEvent[] = [];
    const { db, primary } = await createDBs({
      debug: (event) => debugEvents.push(event),
    });
    const original = createTask(1);
    await new AsyncDB(primary).insert(tasksTable, [original]);

    const persistCommitStarted = deferred();
    const resumePersistCommit = deferred();
    const originalBeginTx = primary.beginTx.bind(primary);
    vi.spyOn(primary, "beginTx").mockImplementation(function* (mode) {
      const tx = yield* originalBeginTx(mode);
      if (mode === "readwrite" || mode === undefined) {
        const originalCommit = tx.commit.bind(tx);
        vi.spyOn(tx, "commit").mockImplementation(function* () {
          persistCommitStarted.resolve();
          yield* unwrap(resumePersistCommit.promise);
          return yield* originalCommit();
        });
      }
      return tx;
    });

    const tx = await db.beginTx();
    await tx.delete(tasksTable, [original.id]);
    await tx.commit();
    await waitOneTurn();
    await expect(persistCommitStarted.promise).resolves.toBeUndefined();

    await expect(
      db.intervalScan(tasksTable, "byId", [
        { eq: [{ col: "id", val: original.id }] },
      ]),
    ).resolves.toEqual([]);

    let slugReadResolved = false;
    const slugRead = db
      .intervalScan(tasksTable, "bySlug", [
        { eq: [{ col: "slug", val: original.slug }] },
      ])
      .then((rows) => {
        slugReadResolved = true;
        return rows;
      });
    await waitOneTurn();
    expect(slugReadResolved).toBe(false);
    expect(
      debugEvents.filter((event) => event.type === "pending-persistence-wait"),
    ).toEqual([
      {
        type: "pending-persistence-wait",
        tableName: tasksTable.tableName,
        indexName: "bySlug",
        clauses: [{ eq: [{ col: "slug", val: original.slug }] }],
        selectOptions: undefined,
        reasons: [
          {
            batchId: 1,
            tableName: tasksTable.tableName,
            rowId: original.id,
            oldValueKnown: false,
            oldValueMatches: false,
            newValueMatches: false,
          },
        ],
      },
    ]);

    resumePersistCommit.resolve();
    await expect(slugRead).resolves.toEqual([]);
  });

  it.each(["insert", "upsert"] as const)(
    "snapshots %s records before callers can mutate them",
    async (operation) => {
      const { db, hybrid, primary, cache } = await createDBs();
      const snapshotTable = defineTable("snapshotRows", {
        id: v.string(),
        payload: v.any(),
      });
      await db.loadTables([snapshotTable]);
      const gate = deferred();
      const begin = primary.beginTx.bind(primary);
      vi.spyOn(primary, "beginTx").mockImplementation(function* (mode) {
        yield* unwrap(gate.promise);
        return yield* begin(mode);
      });
      const row = {
        id: "original",
        payload: { title: "original", bytes: new Uint8Array([1, 2]) },
      };
      const tx = await db.beginTx();
      await tx[operation](snapshotTable, [row]);
      row.id = "mutated";
      row.payload.title = "mutated";
      row.payload.bytes[0] = 9;
      await tx.commit();
      row.payload.bytes[1] = 9;
      const expected = [
        {
          id: "original",
          payload: { title: "original", bytes: new Uint8Array([1, 2]) },
        },
      ];
      try {
        expect(await execAsync(cache.scanAll(snapshotTable))).toEqual(expected);
      } finally {
        gate.resolve();
        await execAsync(hybrid.waitForPersistence());
      }
      expect(await execAsync(primary.scanAll(snapshotTable))).toEqual(expected);
    },
  );

  it("rejects full-queue transactions before publishing cache changes and releases the lock", async () => {
    const { db, hybrid, primary } = await createDBs();
    const gate = deferred();
    const begin = primary.beginTx.bind(primary);
    vi.spyOn(primary, "beginTx").mockImplementation(function* (mode) {
      yield* unwrap(gate.promise);
      return yield* begin(mode);
    });
    for (let i = 0; i < HybridPersistenceQueue.maxPendingBatches; i++) {
      const tx = await db.beginTx();
      await tx.upsert(tasksTable, [createTask(1, String(i))]);
      await tx.commit();
    }
    const tx = await db.beginTx();
    await tx.upsert(tasksTable, [createTask(1, "rejected")]);
    try {
      await expect(tx.commit()).rejects.toThrow("queue is full");
      await expect(tx.commit()).rejects.toThrow("rollbacked tx");
      await expect(tx.rollback()).resolves.toBeUndefined();
      await expect(tx.rollback()).resolves.toBeUndefined();
      await expect(tx.commit()).rejects.toThrow("rollbacked tx");
      const subscribable = new SubscribableDB(hybrid);
      const notified = vi.fn();
      subscribable.subscribe(notified);
      await expect(
        asyncDispatch(
          subscribable,
          (function* () {
            yield* upsert(tasksTable, [createTask(1, "rejected action")]);
          })(),
        ),
      ).rejects.toThrow("queue is full");
      expect(notified).not.toHaveBeenCalled();
      expect(hybrid.isCrashed).toBe(false);
      await expect(
        db.intervalScan(tasksTable, "byId", [
          { eq: [{ col: "id", val: createTask(1).id }] },
        ]),
      ).resolves.toEqual([
        createTask(1, String(HybridPersistenceQueue.maxPendingBatches - 1)),
      ]);
    } finally {
      gate.resolve();
      await execAsync(hybrid.waitForPersistence());
    }
    const retried = await db.beginTx();
    await retried.upsert(tasksTable, [createTask(1, "retried")]);
    await retried.commit();
    await execAsync(hybrid.waitForPersistence());
    expect(await execAsync(primary.scanAll(tasksTable))).toEqual([
      createTask(1, "retried"),
    ]);
  });

  it("retries background persistence failures and crashes the DB after exhausting retries", async () => {
    const debugEvents: HybridDBDebugEvent[] = [];
    const { db, hybrid, primary } = await createDBs({
      debug: (event) => debugEvents.push(event),
    });
    const persistenceError = new Error("primary unavailable");
    const originalBeginTx = primary.beginTx.bind(primary);
    let persistAttempts = 0;
    vi.spyOn(primary, "beginTx").mockImplementation(function* (mode) {
      if (mode === "readwrite" || mode === undefined) {
        persistAttempts++;
        throw persistenceError;
      }
      return yield* originalBeginTx(mode);
    });

    const inserted = createTask(1);
    const tx = await db.beginTx();
    await tx.insert(tasksTable, [inserted]);
    await tx.commit();

    await expect(
      db.intervalScan(tasksTable, "byValue", [
        { eq: [{ col: "value", val: inserted.value }] },
      ]),
    ).rejects.toThrow(HybridDBCrashedError);
    expect(persistAttempts).toBe(3);
    expect(hybrid.isCrashed).toBe(true);

    const persistenceFailureEvents = debugEvents.filter(
      (event) => event.type === "persistence-failure",
    );
    expect(persistenceFailureEvents).toEqual([
      {
        type: "persistence-failure",
        batchId: 1,
        writeCount: 1,
        error: persistenceError,
        attempt: 1,
        maxAttempts: 3,
        retryDelayMs: 10,
        willRetry: true,
      },
      {
        type: "persistence-failure",
        batchId: 1,
        writeCount: 1,
        error: persistenceError,
        attempt: 2,
        maxAttempts: 3,
        retryDelayMs: 20,
        willRetry: true,
      },
      {
        type: "persistence-failure",
        batchId: 1,
        writeCount: 1,
        error: persistenceError,
        attempt: 3,
        maxAttempts: 3,
        retryDelayMs: undefined,
        willRetry: false,
      },
    ]);
    expect(
      debugEvents.some((event) => event.type === "pending-persistence-wait"),
    ).toBe(true);

    // Once crashed, every further read/write throws and no new persistence is
    // attempted, even for cache-only operations.
    await expect(db.insert(tasksTable, [createTask(2)])).rejects.toThrow(
      HybridDBCrashedError,
    );
    await expect(
      db.intervalScan(tasksTable, "byId", [
        { eq: [{ col: "id", val: inserted.id }] },
      ]),
    ).rejects.toThrow(HybridDBCrashedError);
    await expect(db.beginTx()).rejects.toThrow(HybridDBCrashedError);
    expect(persistAttempts).toBe(3);
  });

  it("does not run queued persistence after the DB has crashed", async () => {
    const debugEvents: HybridDBDebugEvent[] = [];
    const { db, hybrid, primary } = await createDBs({
      debug: (event) => debugEvents.push(event),
    });
    const persistenceError = new Error("primary unavailable");
    const originalBeginTx = primary.beginTx.bind(primary);
    let persistAttempts = 0;
    vi.spyOn(primary, "beginTx").mockImplementation(function* (mode) {
      if (mode === "readwrite" || mode === undefined) {
        persistAttempts++;
        throw persistenceError;
      }
      return yield* originalBeginTx(mode);
    });

    const firstTx = await db.beginTx();
    await firstTx.insert(tasksTable, [createTask(1)]);
    await firstTx.commit();

    const secondTx = await db.beginTx();
    await secondTx.insert(tasksTable, [createTask(2)]);
    await secondTx.commit();

    await expect(
      db.intervalScan(tasksTable, "byValue", [
        { eq: [{ col: "value", val: 2 }] },
      ]),
    ).rejects.toThrow(HybridDBCrashedError);

    expect(hybrid.isCrashed).toBe(true);
    expect(persistAttempts).toBe(3);
    expect(
      debugEvents
        .filter((event) => event.type === "persistence-failure")
        .map((event) => event.batchId),
    ).toEqual([1, 1, 1]);
  });

  it("uses parent cache coverage for exact id reads inside write transactions", async () => {
    const debugEvents: HybridDBDebugEvent[] = [];
    const { db, primaryScanSpy } = await createDBs({
      debug: (event) => debugEvents.push(event),
    });
    const task = createTask(1);
    await db.insert(tasksTable, [task]);

    await expect(
      db.intervalScan(tasksTable, "byId", [
        { eq: [{ col: "id", val: task.id }] },
      ]),
    ).resolves.toEqual([task]);

    primaryScanSpy.mockClear();
    debugEvents.length = 0;
    const tx = await db.beginTx();
    await expect(
      tx.intervalScan(tasksTable, "byId", [
        { eq: [{ col: "id", val: task.id }] },
      ]),
    ).resolves.toEqual([task]);
    await tx.rollback();

    expect(primaryScanSpy).not.toHaveBeenCalled();
    expect(debugEvents).toEqual([]);
  });

  it("records sources through SubscribableDB-wrapped HybridDB scans", async () => {
    const { hybrid, primary } = await createDBs();
    const db = new SubscribableDB(hybrid);
    const tasks = [createTask(1), createTask(2), createTask(3)];
    await new AsyncDB(primary).insert(tasksTable, tasks);

    await expect(
      selectAsync(db, {
        selector: selectByValue,
        args: { minValue: 1, maxValue: 3 },
      }),
    ).resolves.toEqual(tasks);

    expect(lastSelectSource()).toBe("persist");
  });

  it("records persist when a limited cache probe falls back to primary", async () => {
    const { hybrid, primary } = await createDBs();
    const tasks = Array.from({ length: 4 }, (_, index) =>
      createTask(index + 1),
    );
    await new AsyncDB(primary).insert(tasksTable, tasks);

    await selectAsync(hybrid, {
      selector: selectByValue,
      args: { minValue: 1, limit: 2 },
    });
    hyperDBTraceStore.clear();

    await expect(
      selectAsync(hybrid, {
        selector: selectByValue,
        args: { minValue: 1, limit: 3 },
      }),
    ).resolves.toEqual(tasks.slice(0, 3));

    expect(lastSelectSource()).toBe("persist");
  });

  it("does not record a scan source for limit 0 traced HybridDB scans", async () => {
    const { hybrid, primary } = await createDBs();
    await new AsyncDB(primary).insert(tasksTable, [createTask(1)]);

    await expect(
      selectAsync(hybrid, {
        selector: selectByValue,
        args: { minValue: 1, limit: 0 },
      }),
    ).resolves.toEqual([]);

    expect(lastSelectSource()).toBeUndefined();
  });

  it("uses the appended id cursor for limited duplicate btree values", async () => {
    const { db, primary, primaryScanSpy } = await createDBs();
    const tasks: Task[] = [
      { ...createTask(1, "A"), id: "a", slug: "task-a" },
      { ...createTask(1, "B"), id: "b", slug: "task-b" },
      { ...createTask(1, "C"), id: "c", slug: "task-c" },
    ];
    await new AsyncDB(primary).insert(tasksTable, tasks);

    await expect(
      db.intervalScan(
        tasksTable,
        "byValue",
        [{ gte: [{ col: "value", val: 1 }], lte: [{ col: "value", val: 1 }] }],
        { limit: 2 },
      ),
    ).resolves.toEqual(tasks.slice(0, 2));

    primaryScanSpy.mockClear();
    await expect(
      db.intervalScan(
        tasksTable,
        "byValue",
        [{ gte: [{ col: "value", val: 1 }], lte: [{ col: "value", val: 1 }] }],
        { limit: 2 },
      ),
    ).resolves.toEqual(tasks.slice(0, 2));
    expect(primaryScanSpy).not.toHaveBeenCalled();

    await expect(
      db.intervalScan(tasksTable, "byValue", [
        { gte: [{ col: "value", val: 1 }], lte: [{ col: "value", val: 1 }] },
      ]),
    ).resolves.toEqual(tasks);
    expect(primaryScanSpy).toHaveBeenCalledTimes(1);
  });

  it("serves hash equality lookups from cache after the first read", async () => {
    const { db, primary, primaryScanSpy } = await createDBs();
    const tasks = [createTask(1, "same"), createTask(2, "same")];
    await new AsyncDB(primary).insert(tasksTable, tasks);

    await expect(
      db.intervalScan(tasksTable, "byTitle", [
        { eq: [{ col: "title", val: "same" }] },
      ]),
    ).resolves.toEqual(tasks);
    expect(primaryScanSpy).toHaveBeenCalledTimes(1);

    primaryScanSpy.mockClear();
    await expect(
      db.intervalScan(tasksTable, "byTitle", [
        { eq: [{ col: "title", val: "same" }] },
      ]),
    ).resolves.toEqual(tasks);
    expect(primaryScanSpy).not.toHaveBeenCalled();
  });

  it("marks uniqhash values covered when rows are loaded through another index", async () => {
    const { db, primary, primaryScanSpy } = await createDBs();
    const tasks = [createTask(1), createTask(2)];
    await new AsyncDB(primary).insert(tasksTable, tasks);

    await expect(
      db.intervalScan(tasksTable, "byValue", [
        { gte: [{ col: "value", val: 1 }], lte: [{ col: "value", val: 2 }] },
      ]),
    ).resolves.toEqual(tasks);
    expect(primaryScanSpy).toHaveBeenCalledTimes(1);

    primaryScanSpy.mockClear();
    await expect(
      db.intervalScan(tasksTable, "bySlug", [
        { eq: [{ col: "slug", val: "task-1" }] },
      ]),
    ).resolves.toEqual([tasks[0]]);
    expect(primaryScanSpy).not.toHaveBeenCalled();
  });

  it("does not mark non-unique hash buckets covered when rows are loaded through another index", async () => {
    const { db, primary, primaryScanSpy } = await createDBs();
    const tasks = [createTask(1, "same"), createTask(2, "same")];
    await new AsyncDB(primary).insert(tasksTable, tasks);

    await expect(
      db.intervalScan(tasksTable, "byValue", [
        { gte: [{ col: "value", val: 1 }], lte: [{ col: "value", val: 2 }] },
      ]),
    ).resolves.toEqual(tasks);

    primaryScanSpy.mockClear();
    await expect(
      db.intervalScan(tasksTable, "byTitle", [
        { eq: [{ col: "title", val: "same" }] },
      ]),
    ).resolves.toEqual(tasks);
    expect(primaryScanSpy).toHaveBeenCalledTimes(1);
  });

  it("does not mark a limited non-id hash lookup as fully cached", async () => {
    const { db, primary, primaryScanSpy } = await createDBs();
    const tasks = [createTask(1, "same"), createTask(2, "same")];
    await new AsyncDB(primary).insert(tasksTable, tasks);

    await expect(
      db.intervalScan(
        tasksTable,
        "byTitle",
        [{ eq: [{ col: "title", val: "same" }] }],
        { limit: 1 },
      ),
    ).resolves.toEqual([tasks[0]]);

    primaryScanSpy.mockClear();
    await expect(
      db.intervalScan(tasksTable, "byTitle", [
        { eq: [{ col: "title", val: "same" }] },
      ]),
    ).resolves.toEqual(tasks);
    expect(primaryScanSpy).toHaveBeenCalledTimes(1);
  });

  const holdNextPrimaryScan = (primary: DB) => {
    const read = deferred();
    const resume = deferred();
    const originalPrimaryScan = DB.prototype.intervalScan.bind(primary);
    vi.spyOn(primary, "intervalScan").mockImplementationOnce(
      function* (table, indexName, clauses, selectOptions) {
        const rows = yield* originalPrimaryScan(
          table,
          indexName,
          clauses,
          selectOptions,
        );
        read.resolve();
        yield* unwrap(resume.promise);
        return rows;
      },
    );
    return { read: read.promise, resume: resume.resolve };
  };

  const byValueRange = (min: number, max: number) => [
    { gte: [{ col: "value", val: min }], lte: [{ col: "value", val: max }] },
  ];

  const cachedRow = async (cache: DB, id: string) =>
    new AsyncDB(cache).intervalScan(tasksTable, "byIds", [
      { eq: [{ col: "id", val: id }] },
    ]);

  it("lets writes commit while a read miss reads the primary", async () => {
    const { db, primary, cache } = await createDBs();
    const tasks = [createTask(1), createTask(2)];
    await new AsyncDB(primary).insert(tasksTable, tasks);

    const scan = holdNextPrimaryScan(primary);
    const readPromise = db.intervalScan(
      tasksTable,
      "byValue",
      byValueRange(1, 2),
    );
    await scan.read;

    let txResolved = false;
    const txPromise = db.beginTx().then((tx) => {
      txResolved = true;
      return tx;
    });
    await waitOneTurn();
    expect(txResolved).toBe(true);
    const tx = await txPromise;
    const renamed = createTask(1, "Renamed");
    await tx.upsert(tasksTable, [renamed]);
    await tx.commit();

    scan.resume();
    // What the primary held when the miss read it.
    await expect(readPromise).resolves.toEqual(tasks);
    // Those rows did not replace the commit in the cache.
    expect(await cachedRow(cache, "001")).toEqual([renamed]);
    await expect(
      db.intervalScan(tasksTable, "byValue", byValueRange(1, 2)),
    ).resolves.toEqual([renamed, createTask(2)]);
  });

  it("fills the cache from a read miss when writes elsewhere commit during it", async () => {
    const { db, primary, primaryScanSpy } = await createDBs();
    const tasks = [createTask(1), createTask(2)];
    await new AsyncDB(primary).insert(tasksTable, tasks);

    const scan = holdNextPrimaryScan(primary);
    const readPromise = db.intervalScan(
      tasksTable,
      "byValue",
      byValueRange(1, 2),
    );
    await scan.read;
    const tx = await db.beginTx();
    await tx.insert(tasksTable, [createTask(8)]);
    await tx.commit();

    scan.resume();
    await expect(readPromise).resolves.toEqual(tasks);
    const primaryReads = primaryScanSpy.mock.calls.length;
    await expect(
      db.intervalScan(tasksTable, "byValue", byValueRange(1, 2)),
    ).resolves.toEqual(tasks);
    expect(primaryScanSpy.mock.calls.length).toBe(primaryReads);
  });

  it("does not let a read miss overwrite a refresh that landed during it", async () => {
    const { db, hybrid, primary, cache } = await createDBs();
    const stored = new AsyncDB(primary);
    await stored.insert(tasksTable, [createTask(1)]);

    const scan = holdNextPrimaryScan(primary);
    const readPromise = db.intervalScan(
      tasksTable,
      "byValue",
      byValueRange(1, 2),
    );
    await scan.read;
    // Another tab's write, loaded by refresh.
    const fromOtherTab = createTask(1, "From another tab");
    await stored.upsert(tasksTable, [fromOtherTab]);
    const refreshed = execAsync(
      hybrid.refresh([{ table: tasksTable, ids: ["001"] }]),
    );
    await waitOneTurn();

    scan.resume();
    await refreshed;
    await expect(readPromise).resolves.toEqual([createTask(1)]);
    expect(await cachedRow(cache, "001")).toEqual([fromOtherTab]);
  });

  it("does not let a read miss overwrite a newer miss of the same rows", async () => {
    const { db, primary, cache } = await createDBs();
    const stored = new AsyncDB(primary);
    await stored.insert(tasksTable, [createTask(1)]);

    const scan = holdNextPrimaryScan(primary);
    const olderRead = db.intervalScan(
      tasksTable,
      "byValue",
      byValueRange(1, 2),
    );
    await scan.read;
    const fromOtherTab = createTask(1, "From another tab");
    await stored.upsert(tasksTable, [fromOtherTab]);
    await expect(
      db.intervalScan(tasksTable, "byValue", [
        { eq: [{ col: "value", val: 1 }] },
      ]),
    ).resolves.toEqual([fromOtherTab]);

    scan.resume();
    await expect(olderRead).resolves.toEqual([createTask(1)]);
    expect(await cachedRow(cache, "001")).toEqual([fromOtherTab]);
  });

  it("serves cached scans without waiting for a held lock", async () => {
    const { db, hybrid } = await createDBs();
    const range = [
      { gte: [{ col: "value", val: 1 }], lte: [{ col: "value", val: 9 }] },
    ];
    await db.insert(tasksTable, [createTask(1)]);
    await db.intervalScan(tasksTable, "byValue", range);

    const writer = await db.beginTx();
    await writer.insert(tasksTable, [createTask(2)]);

    // execSync throws if the scan awaits anything, such as the lock.
    expect(execSync(hybrid.intervalScan(tasksTable, "byValue", range))).toEqual(
      [createTask(1)],
    );
    const reader = execSync(hybrid.beginTx("readonly"));
    expect(execSync(reader.intervalScan(tasksTable, "byValue", range))).toEqual(
      [createTask(1)],
    );
    execSync(reader.rollback());

    await writer.commit();
    expect(execSync(hybrid.intervalScan(tasksTable, "byValue", range))).toEqual(
      [createTask(1), createTask(2)],
    );
  });

  it("serves cached scans while another scan reads the primary", async () => {
    const { db, hybrid, primary } = await createDBs();
    const cachedRange = [{ eq: [{ col: "value", val: 1 }] }];
    await db.insert(tasksTable, [createTask(1)]);
    await new AsyncDB(primary).insert(tasksTable, [createTask(5)]);
    await db.intervalScan(tasksTable, "byValue", cachedRange);

    const resumeScan = deferred();
    const originalPrimaryScan = DB.prototype.intervalScan.bind(primary);
    vi.spyOn(primary, "intervalScan").mockImplementation(
      function* (table, indexName, clauses, selectOptions) {
        yield* unwrap(resumeScan.promise);
        return yield* originalPrimaryScan(
          table,
          indexName,
          clauses,
          selectOptions,
        );
      },
    );
    const slowRead = db.intervalScan(tasksTable, "byValue", [
      { eq: [{ col: "value", val: 5 }] },
    ]);
    await waitOneTurn();

    expect(
      execSync(hybrid.intervalScan(tasksTable, "byValue", cachedRange)),
    ).toEqual([createTask(1)]);

    resumeScan.resolve();
    await expect(slowRead).resolves.toEqual([createTask(5)]);
  });

  it("does not let a read miss through a table copy overwrite a write", async () => {
    const { db, hybrid, primary, cache } = await createDBs();
    await new AsyncDB(primary).insert(tasksTable, [createTask(1)]);

    const scan = holdNextPrimaryScan(primary);
    const read = execAsync(
      hybrid.intervalScan(
        tasksTable.with(defineAnnotation("test.copy")()),
        "byValue",
        byValueRange(1, 2),
      ),
    );
    await scan.read;
    const renamed = createTask(1, "Renamed");
    await db.upsert(tasksTable, [renamed]);

    scan.resume();
    await expect(read).resolves.toEqual([createTask(1)]);
    expect(await cachedRow(cache, "001")).toEqual([renamed]);
  });

  it("makes a read miss through a table copy wait for a pending write", async () => {
    const { db, hybrid, primary } = await createDBs();
    await new AsyncDB(primary).insert(tasksTable, [createTask(1)]);
    const persistCommitStarted = deferred();
    const resumePersistCommit = deferred();
    const originalBeginTx = primary.beginTx.bind(primary);
    vi.spyOn(primary, "beginTx").mockImplementation(function* (mode) {
      const tx = yield* originalBeginTx(mode);
      if (mode === "readwrite" || mode === undefined) {
        const originalCommit = tx.commit.bind(tx);
        vi.spyOn(tx, "commit").mockImplementation(function* () {
          persistCommitStarted.resolve();
          yield* unwrap(resumePersistCommit.promise);
          return yield* originalCommit();
        });
      }
      return tx;
    });
    const renamed = createTask(1, "Renamed");
    const tx = await db.beginTx();
    await tx.upsert(tasksTable, [renamed]);
    await tx.commit();
    await persistCommitStarted.promise;

    const read = execAsync(
      hybrid.intervalScan(
        tasksTable.with(defineAnnotation("test.copy")()),
        "byValue",
        byValueRange(1, 2),
      ),
    );
    resumePersistCommit.resolve();
    await expect(read).resolves.toEqual([renamed]);
  });

  it("does not let a read miss bring back a row a refresh found deleted", async () => {
    const { db, hybrid, primary, cache } = await createDBs();
    const stored = new AsyncDB(primary);
    await stored.insert(tasksTable, [createTask(1)]);

    const scan = holdNextPrimaryScan(primary);
    const read = db.intervalScan(tasksTable, "byValue", byValueRange(1, 2));
    await scan.read;
    await stored.delete(tasksTable, ["001"]);
    await execAsync(hybrid.refresh([{ table: tasksTable, ids: ["001"] }]));

    scan.resume();
    await expect(read).resolves.toEqual([createTask(1)]);
    expect(await cachedRow(cache, "001")).toEqual([]);
  });

  it("does not let a read miss overwrite a row that moved out of its range", async () => {
    const { db, primary, cache } = await createDBs();
    const stored = new AsyncDB(primary);
    await stored.insert(tasksTable, [createTask(1)]);

    const scan = holdNextPrimaryScan(primary);
    const read = db.intervalScan(tasksTable, "byValue", byValueRange(1, 2));
    await scan.read;
    const moved = { ...createTask(1), value: 8 };
    await stored.upsert(tasksTable, [moved]);
    await expect(
      db.intervalScan(tasksTable, "byValue", [
        { eq: [{ col: "value", val: 8 }] },
      ]),
    ).resolves.toEqual([moved]);

    scan.resume();
    await expect(read).resolves.toEqual([createTask(1)]);
    expect(await cachedRow(cache, "001")).toEqual([moved]);
  });

  it("does not let a read miss overwrite rows a committed transaction loaded", async () => {
    const { db, primary, cache } = await createDBs();
    const stored = new AsyncDB(primary);
    await stored.insert(tasksTable, [createTask(1)]);

    const scan = holdNextPrimaryScan(primary);
    const read = db.intervalScan(tasksTable, "byValue", byValueRange(1, 2));
    await scan.read;
    const fromOtherTab = createTask(1, "From another tab");
    await stored.upsert(tasksTable, [fromOtherTab]);
    const tx = await db.beginTx();
    await expect(
      tx.intervalScan(tasksTable, "byIds", [
        { eq: [{ col: "id", val: "001" }] },
      ]),
    ).resolves.toEqual([fromOtherTab]);
    await tx.commit();

    scan.resume();
    await expect(read).resolves.toEqual([createTask(1)]);
    expect(await cachedRow(cache, "001")).toEqual([fromOtherTab]);
  });

  it("opens one primary transaction for concurrent misses of a readonly transaction", async () => {
    const { hybrid, primary } = await createDBs();
    await new AsyncDB(primary).insert(tasksTable, [
      createTask(1),
      createTask(5),
    ]);
    vi.spyOn(primary, "canUseReadonlyTransactionsForSelectors").mockReturnValue(
      true,
    );
    const originalBeginTx = DB.prototype.beginTx.bind(primary);
    const beginTx = vi
      .spyOn(primary, "beginTx")
      .mockImplementation(function* (mode) {
        yield* unwrap(waitOneTurn());
        return yield* originalBeginTx(mode);
      });

    const reader = execSync(hybrid.beginTx("readonly"));
    await expect(
      Promise.all([
        execAsync(
          reader.intervalScan(tasksTable, "byValue", [
            { eq: [{ col: "value", val: 1 }] },
          ]),
        ),
        execAsync(
          reader.intervalScan(tasksTable, "byValue", [
            { eq: [{ col: "value", val: 5 }] },
          ]),
        ),
      ]),
    ).resolves.toEqual([[createTask(1)], [createTask(5)]]);
    await execAsync(reader.rollback());
    expect(beginTx).toHaveBeenCalledTimes(1);
  });

  it("answers read misses while a write transaction holds the lock, without filling the cache", async () => {
    const { db, hybrid, primary, primaryScanSpy } = await createDBs();
    await new AsyncDB(primary).insert(tasksTable, [createTask(1)]);
    const range = [{ eq: [{ col: "value", val: 1 }] }];
    const writer = await db.beginTx();
    await writer.insert(tasksTable, [createTask(2)]);

    const notBlocked = <T>(promise: Promise<T>) =>
      Promise.race([promise, waitOneTurn().then(() => "blocked" as const)]);
    await expect(
      notBlocked(db.intervalScan(tasksTable, "byValue", range)),
    ).resolves.toEqual([createTask(1)]);
    const reader = execSync(hybrid.beginTx("readonly"));
    await expect(
      notBlocked(execAsync(reader.intervalScan(tasksTable, "byValue", range))),
    ).resolves.toEqual([createTask(1)]);
    execSync(reader.rollback());

    await writer.commit();
    // Not filled: answering it again reads the primary.
    const primaryReads = primaryScanSpy.mock.calls.length;
    await expect(
      db.intervalScan(tasksTable, "byValue", range),
    ).resolves.toEqual([createTask(1)]);
    expect(primaryScanSpy.mock.calls.length).toBe(primaryReads + 1);
  });

  it("makes cached scans wait while tables load", async () => {
    const { db, primary } = await createDBs();
    const range = [{ eq: [{ col: "value", val: 1 }] }];
    await db.insert(tasksTable, [createTask(1)]);
    await db.intervalScan(tasksTable, "byValue", range);

    const resumeLoad = deferred();
    const originalLoad = DB.prototype.loadTables.bind(primary);
    vi.spyOn(primary, "loadTables").mockImplementation(function* (tables) {
      yield* unwrap(resumeLoad.promise);
      return yield* originalLoad(tables);
    });
    const loading = db.loadTables([tasksTable]);
    await waitOneTurn();

    let read = false;
    const readPromise = db
      .intervalScan(tasksTable, "byValue", range)
      .then((rows) => {
        read = true;
        return rows;
      });
    await waitOneTurn();
    expect(read).toBe(false);

    resumeLoad.resolve();
    await loading;
    // The read ran after the reload, so it saw what the primary holds then.
    await expect(readPromise).resolves.toEqual(
      await new AsyncDB(primary).intervalScan(tasksTable, "byValue", range),
    );
  });

  it("shares the concurrency lock across withTraits wrappers", async () => {
    const { hybrid } = await createDBs();
    const db = new AsyncDB(hybrid);
    const traitedDb = new AsyncDB(hybrid.withTraits({ type: "traited" }));

    const writer = await traitedDb.beginTx();
    let txResolved = false;
    const txPromise = db.beginTx().then((tx) => {
      txResolved = true;
      return tx;
    });
    await waitOneTurn();
    expect(txResolved).toBe(false);

    await writer.rollback();
    const tx = await txPromise;
    expect(txResolved).toBe(true);
    await tx.rollback();
  });

  it("writes through to primary and cache synchronously", async () => {
    const { db, primary, cache } = await createDBs();
    const task = createTask(1);

    await db.insert(tasksTable, [task]);
    await expect(
      new AsyncDB(primary).intervalScan(tasksTable, "byValue", [
        { eq: [{ col: "value", val: 1 }] },
      ]),
    ).resolves.toEqual([task]);
    await expect(
      new AsyncDB(cache).intervalScan(tasksTable, "byValue", [
        { eq: [{ col: "value", val: 1 }] },
      ]),
    ).resolves.toEqual([task]);

    const updated = { ...task, title: "updated" };
    await db.upsert(tasksTable, [updated]);
    await expect(
      new AsyncDB(primary).intervalScan(tasksTable, "byTitle", [
        { eq: [{ col: "title", val: "updated" }] },
      ]),
    ).resolves.toEqual([updated]);
    await expect(
      new AsyncDB(cache).intervalScan(tasksTable, "byTitle", [
        { eq: [{ col: "title", val: "updated" }] },
      ]),
    ).resolves.toEqual([updated]);

    await db.delete(tasksTable, [task.id]);
    await expect(
      new AsyncDB(primary).intervalScan(tasksTable, "byValue", [
        { eq: [{ col: "value", val: 1 }] },
      ]),
    ).resolves.toEqual([]);
    await expect(
      new AsyncDB(cache).intervalScan(tasksTable, "byValue", [
        { eq: [{ col: "value", val: 1 }] },
      ]),
    ).resolves.toEqual([]);
  });

  it("keeps transaction reads and writes consistent before commit", async () => {
    const { db, primary, primaryScanSpy } = await createDBs();
    const tasks = [createTask(1), createTask(2)];
    await new AsyncDB(primary).insert(tasksTable, tasks);

    const tx = await db.beginTx();
    await expect(
      tx.intervalScan(tasksTable, "byValue", [
        { gte: [{ col: "value", val: 1 }], lte: [{ col: "value", val: 2 }] },
      ]),
    ).resolves.toEqual(tasks);

    const inserted = createTask(3);
    await tx.insert(tasksTable, [inserted]);
    await expect(
      tx.intervalScan(tasksTable, "byValue", [
        { gte: [{ col: "value", val: 1 }], lte: [{ col: "value", val: 3 }] },
      ]),
    ).resolves.toEqual([...tasks, inserted]);

    await tx.commit();
    primaryScanSpy.mockClear();
    await expect(
      db.intervalScan(tasksTable, "byValue", [
        { gte: [{ col: "value", val: 1 }], lte: [{ col: "value", val: 2 }] },
      ]),
    ).resolves.toEqual(tasks);
    expect(primaryScanSpy).not.toHaveBeenCalled();
  });

  it("reuses transaction scan coverage after returning cache with pending writes", async () => {
    const { db, primary, primaryScanSpy } = await createDBs();
    const tasks = [createTask(1), createTask(2)];
    await new AsyncDB(primary).insert(tasksTable, tasks);

    const tx = await db.beginTx();
    const inserted = createTask(3);
    await tx.insert(tasksTable, [inserted]);
    const clauses = [
      { gte: [{ col: "value", val: 1 }], lte: [{ col: "value", val: 3 }] },
    ];

    primaryScanSpy.mockClear();
    await expect(
      tx.intervalScan(tasksTable, "byValue", clauses),
    ).resolves.toEqual([...tasks, inserted]);
    expect(primaryScanSpy).toHaveBeenCalledTimes(1);

    primaryScanSpy.mockClear();
    await expect(
      tx.intervalScan(tasksTable, "byValue", clauses),
    ).resolves.toEqual([...tasks, inserted]);
    expect(primaryScanSpy).not.toHaveBeenCalled();

    await tx.rollback();
  });

  it("publishes uniqhash coverage from committed cache transactions", async () => {
    const { db, primaryScanSpy } = await createDBs();
    const inserted = createTask(1);

    const tx = await db.beginTx();
    await tx.insert(tasksTable, [inserted]);
    await tx.commit();

    primaryScanSpy.mockClear();
    await expect(
      db.intervalScan(tasksTable, "bySlug", [
        { eq: [{ col: "slug", val: inserted.slug }] },
      ]),
    ).resolves.toEqual([inserted]);
    expect(primaryScanSpy).not.toHaveBeenCalled();
  });

  it("does not publish transaction cache coverage on rollback", async () => {
    const { db, primary, primaryScanSpy } = await createDBs();
    const tasks = [createTask(1), createTask(2)];
    await new AsyncDB(primary).insert(tasksTable, tasks);

    const tx = await db.beginTx();
    await expect(
      tx.intervalScan(tasksTable, "byValue", [
        { gte: [{ col: "value", val: 1 }], lte: [{ col: "value", val: 2 }] },
      ]),
    ).resolves.toEqual(tasks);
    await tx.rollback();

    primaryScanSpy.mockClear();
    await expect(
      db.intervalScan(tasksTable, "byValue", [
        { gte: [{ col: "value", val: 1 }], lte: [{ col: "value", val: 2 }] },
      ]),
    ).resolves.toEqual(tasks);
    expect(primaryScanSpy).toHaveBeenCalledTimes(1);
  });
});

describe("HybridDB uncached tables", () => {
  const notesTable = defineTable("hybridNotes", {
    id: v.string(),
    value: v.number(),
  }).index("byValue", ["value"]);

  const createUncachedDBs = async () => {
    const dbs = await createDBs({ uncachedTables: [tasksTable] });
    await dbs.db.loadTables([tasksTable, notesTable]);
    return dbs;
  };

  const allTasks = (db: AsyncDB | DB) =>
    db instanceof DB
      ? new AsyncDB(db).intervalScan(tasksTable, "byIds", [{}])
      : db.intervalScan(tasksTable, "byIds", [{}]);

  it("reads and writes through the primary only", async () => {
    const { db, cache, primaryScanSpy } = await createUncachedDBs();
    const tasks = [createTask(1), createTask(2)];
    await db.insert(tasksTable, tasks);
    await db.upsert(tasksTable, [{ ...tasks[0]!, title: "renamed" }]);
    await db.delete(tasksTable, [tasks[1]!.id]);

    const expected = [{ ...tasks[0]!, title: "renamed" }];
    await expect(allTasks(db)).resolves.toEqual(expected);
    await expect(allTasks(db)).resolves.toEqual(expected);
    expect(primaryScanSpy).toHaveBeenCalledTimes(2);
    await expect(allTasks(cache)).resolves.toEqual([]);
  });

  it("serves a transaction its own writes and keeps them out of the cache", async () => {
    const { db, hybrid, primary, cache } = await createUncachedDBs();
    const stored = createTask(1);
    await db.insert(tasksTable, [stored]);

    const tx = await db.beginTx();
    const inserted = createTask(2);
    const discarded = createTask(3);
    await tx.insert(tasksTable, [inserted, discarded]);
    await tx.upsert(tasksTable, [{ ...stored, title: "renamed" }]);
    await tx.delete(tasksTable, [discarded.id]);
    await tx.insert(notesTable, [{ id: "note", value: 1 }]);
    const renamed = { ...stored, title: "renamed" };
    await expect(
      tx.intervalScan(tasksTable, "byValue", [
        { gte: [{ col: "value", val: 1 }] },
      ]),
    ).resolves.toEqual([renamed, inserted]);
    await tx.commit();

    await expect(allTasks(cache)).resolves.toEqual([]);
    await expect(
      new AsyncDB(cache).intervalScan(notesTable, "byValue", [{}]),
    ).resolves.toEqual([{ id: "note", value: 1 }]);
    await execAsync(hybrid.waitForPersistence());
    await expect(allTasks(primary)).resolves.toEqual([renamed, inserted]);
    await expect(allTasks(db)).resolves.toEqual([renamed, inserted]);
  });

  it("waits for pending persistence before reading", async () => {
    const { db, primary } = await createUncachedDBs();
    const resumePersistCommit = deferred();
    const originalBeginTx = primary.beginTx.bind(primary);
    vi.spyOn(primary, "beginTx").mockImplementation(function* (mode) {
      const tx = yield* originalBeginTx(mode);
      if (mode === "readwrite" || mode === undefined) {
        const originalCommit = tx.commit.bind(tx);
        vi.spyOn(tx, "commit").mockImplementation(function* () {
          yield* unwrap(resumePersistCommit.promise);
          return yield* originalCommit();
        });
      }
      return tx;
    });

    const task = createTask(1);
    const tx = await db.beginTx();
    await tx.insert(tasksTable, [task]);
    await tx.commit();

    let resolved = false;
    const read = allTasks(db).then((rows) => {
      resolved = true;
      return rows;
    });
    await waitOneTurn();
    expect(resolved).toBe(false);
    resumePersistCommit.resolve();
    await expect(read).resolves.toEqual([task]);
  });

  it("does not let transaction reads publish cache coverage", async () => {
    const { db, primaryScanSpy } = await createUncachedDBs();
    const task = createTask(1);
    await db.insert(tasksTable, [task]);

    const tx = await db.beginTx();
    await expect(
      tx.intervalScan(tasksTable, "bySlug", [
        { eq: [{ col: "slug", val: task.slug }] },
      ]),
    ).resolves.toEqual([task]);
    await tx.commit();

    primaryScanSpy.mockClear();
    await expect(
      db.intervalScan(tasksTable, "bySlug", [
        { eq: [{ col: "slug", val: task.slug }] },
      ]),
    ).resolves.toEqual([task]);
    expect(primaryScanSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects preloading an uncached table", async () => {
    const { hybrid } = await createUncachedDBs();
    await expect(
      execAsync(
        hybrid.preloadTables([{ table: tasksTable, scanIndex: "byIds" }]),
      ),
    ).rejects.toThrow("cannot preload uncached table");
  });
});

describe("HybridDB uncached table selectors", () => {
  it("does not prime the cache with selectors that read uncached tables", async () => {
    const { hybrid } = await createDBs({ uncachedTables: [tasksTable] });
    const db = new SubscribableDB(hybrid);
    const task = createTask(1);
    await new AsyncDB(db).insert(tasksTable, [task]);
    const projectTasks = createSelector()({
      name: "uncachedProjectTasks",
      args: { projectId: v.string() },
      handler: function* uncachedProjectTasks({ projectId }) {
        return yield* selectFrom(tasksTable, "byProjectValue").where((q) =>
          q.eq("projectId", projectId),
        );
      },
    });

    await expect(
      preloadSelectorAsync(db, {
        selector: projectTasks,
        args: { projectId: "a" },
      }),
    ).resolves.toEqual([task]);
    const cached = createCachedSelectorStoreSync(
      getSubscribableHybridCacheDB(db)!,
      { selector: projectTasks, args: { projectId: "a" } },
    );
    expect(cached.getSnapshot()).toEqual([]);
  });
});
