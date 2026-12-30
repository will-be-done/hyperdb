import { describe, expect, it, vi } from "vitest";
import {
  asyncDispatch,
  createAction,
  insert,
} from "../../commands/action/builders";
import { selectFrom } from "../../commands/selector/builder";
import { createSelector, selectAsync } from "../../commands/selector/selector";
import { execAsync } from "../../core/executor";
import type { HyperDB } from "../../core/contracts";
import { DuplicateIdError, isHyperDBError } from "../../core/errors";
import type { SelectorGenerator } from "../../commands/command-types";
import { DB } from "../../runtime/db";
import {
  deleteTestIndexedDB,
  uniqueTestDBName,
} from "../../test-utils/indexeddb";
import { HybridDB } from "../../runtime/hybrid-db";
import { BptreeInmemDriver } from "../inmemory/bptree-inmem-driver";
import { getSqliteIndexSortKeyValue } from "../sqlite/sqlite-common";
import { defineTable } from "../../schema/table";
import { v } from "../../schema/values";
import {
  logIdbDriverDebugEvent,
  openIndexedDBDriver,
  type OpenIndexedDBDriverOptions,
} from "./idb-driver";

// One-off read through a throwaway selector.
const readOnce = <T>(db: HyperDB, handler: () => SelectorGenerator<T>) =>
  selectAsync(db, {
    selector: createSelector()({ name: "browserTestRead", args: {}, handler }),
    args: {},
  });

const tasksTable = defineTable("idbTasks", {
  id: v.string(),
  title: v.string(),
  projectId: v.string(),
  rank: v.number(),
})
  .index("byTitle", ["title"], { type: "hash" })
  .index("byProjectRank", ["projectId", "rank"]);

const reloadTableV1 = defineTable("idbReload", {
  id: v.string(),
  title: v.string(),
});

const reloadTableV2 = defineTable("idbReload", {
  id: v.string(),
  title: v.string(),
}).index("byTitle", ["title"]);

const rawRowsTable = defineTable("idbRawRows", {
  id: v.string(),
  count: v.bigint(),
  bytes: v.arrayBuffer(),
}).index("byCount", ["count"]);

const action = createAction();

const deleteDatabase = deleteTestIndexedDB;

async function createDB(options: OpenIndexedDBDriverOptions = {}): Promise<DB> {
  const dbName = uniqueTestDBName("hyperdb-idb-driver");
  await deleteDatabase(dbName);
  return new DB(await openIndexedDBDriver(dbName, options));
}

type GetAllRecordsHost = {
  getAllRecords: (options?: unknown) => IDBRequest<unknown>;
};

type RawStoredRecord = {
  row: Record<string, unknown>;
  indexes: Record<string, ArrayBuffer>;
};

function spyOnGetAllRecords<T extends object>(prototype: T) {
  return "getAllRecords" in prototype
    ? vi.spyOn(prototype as T & GetAllRecordsHost, "getAllRecords")
    : undefined;
}

describe("IdbDriver", () => {
  it("stores rows in native per-table object stores", async () => {
    const dbName = uniqueTestDBName("hyperdb-idb-driver");
    await deleteDatabase(dbName);

    const driver = await openIndexedDBDriver(dbName);
    const db = new DB(driver);
    await execAsync(db.loadTables([tasksTable]));
    driver.close();

    const rawDb = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(dbName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(request.error ?? new Error("Failed to inspect IDB database"));
    });

    try {
      expect(rawDb.objectStoreNames.contains("rows")).toBe(false);
      expect(rawDb.objectStoreNames.contains("indexEntries")).toBe(false);
      expect(rawDb.objectStoreNames.contains("hyperdb:idbTasks")).toBe(true);

      const tx = rawDb.transaction("hyperdb:idbTasks", "readonly");
      const store = tx.objectStore("hyperdb:idbTasks");
      // byId is served by the store's primary key, not a native index.
      expect(Array.from(store.indexNames).sort()).toEqual([
        "byProjectRank",
        "byTitle",
      ]);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("Inspection aborted"));
      });
    } finally {
      rawDb.close();
      await deleteDatabase(dbName);
    }
  });

  it("stores IDB row payloads without storage encoding wrappers", async () => {
    const dbName = uniqueTestDBName("hyperdb-idb-driver");
    await deleteDatabase(dbName);

    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const driver = await openIndexedDBDriver(dbName);
    const db = new DB(driver);
    await execAsync(db.loadTables([rawRowsTable]));
    await execAsync(
      db.insert(rawRowsTable, [{ id: "row-1", count: 42n, bytes }]),
    );
    driver.close();

    const rawDb = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(dbName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(request.error ?? new Error("Failed to inspect raw row"));
    });

    try {
      const tx = rawDb.transaction("hyperdb:idbRawRows", "readonly");
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () =>
          reject(tx.error ?? new Error("Raw row inspection aborted"));
        tx.onerror = () =>
          reject(tx.error ?? new Error("Raw row inspection failed"));
      });
      const stored = await new Promise<RawStoredRecord>((resolve, reject) => {
        const request = tx.objectStore("hyperdb:idbRawRows").get("row-1");
        request.onsuccess = () => resolve(request.result as RawStoredRecord);
        request.onerror = () =>
          reject(request.error ?? new Error("Failed to read raw row"));
      });
      await done;

      expect(stored.row.count).toBe(42n);
      expect(stored.row.bytes).toBeInstanceOf(ArrayBuffer);
      expect(stored.row.count).not.toEqual({
        $hyperdbType: "bigint",
        value: "42",
      });
      expect(stored.indexes.byCount).toBeInstanceOf(ArrayBuffer);
      expect(new Uint8Array(stored.indexes.byCount)).toEqual(
        getSqliteIndexSortKeyValue(rawRowsTable, "byCount", {
          id: "row-1",
          count: 42n,
          bytes,
        }),
      );
    } finally {
      rawDb.close();
      await deleteDatabase(dbName);
    }
  });

  it("loads tables and supports insert, scan, upsert, and delete", async () => {
    const db = await createDB();
    await execAsync(db.loadTables([tasksTable]));

    const first = {
      id: "task-1",
      title: "First",
      projectId: "project-1",
      rank: 2,
    };
    const second = {
      id: "task-2",
      title: "Second",
      projectId: "project-1",
      rank: 1,
    };

    await execAsync(db.insert(tasksTable, [first, second]));

    expect(
      await execAsync(
        db.intervalScan(tasksTable, "byProjectRank", [
          { eq: [{ col: "projectId", val: "project-1" }] },
        ]),
      ),
    ).toEqual([second, first]);

    expect(
      await execAsync(
        db.intervalScan(tasksTable, "byTitle", [
          { eq: [{ col: "title", val: "First" }] },
        ]),
      ),
    ).toEqual([first]);

    const updated = { ...first, title: "Updated", rank: 3 };
    await execAsync(db.upsert(tasksTable, [updated]));

    expect(
      await execAsync(
        db.intervalScan(tasksTable, "byProjectRank", [
          { eq: [{ col: "projectId", val: "project-1" }] },
        ]),
      ),
    ).toEqual([second, updated]);

    await execAsync(db.delete(tasksTable, ["task-2"]));
    expect(
      await execAsync(
        db.intervalScan(tasksTable, "byProjectRank", [
          { eq: [{ col: "projectId", val: "project-1" }] },
        ]),
      ),
    ).toEqual([updated]);
  });

  it("logs transactions, writes, and indexed scans", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    try {
      const db = await createDB({ debug: logIdbDriverDebugEvent });
      await execAsync(db.loadTables([tasksTable]));

      await execAsync(
        db.insert(tasksTable, [
          { id: "task-1", title: "First", projectId: "project-1", rank: 2 },
          { id: "task-2", title: "Second", projectId: "project-1", rank: 1 },
        ]),
      );
      await execAsync(
        db.intervalScan(tasksTable, "byProjectRank", [
          { eq: [{ col: "projectId", val: "project-1" }] },
        ]),
      );

      const messages = logSpy.mock.calls.map(([message]) => String(message));
      expect(
        messages.some((message) =>
          /IDB transaction start .* tx \d+ .* mode readwrite/.test(message),
        ),
      ).toBe(true);
      expect(
        messages.some((message) =>
          /IDB transaction commit .* tx \d+ .* mode readwrite/.test(message),
        ),
      ).toBe(true);
      expect(
        messages.some((message) =>
          /IDB insert .* table idbTasks .* 2 rows/.test(message),
        ),
      ).toBe(true);
      expect(
        messages.some((message) =>
          /IDB scan .* table idbTasks .* using index byProjectRank .* 2 rows/.test(
            message,
          ),
        ),
      ).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("includes selector context and transaction ids in readonly logs", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const selector = createSelector()({
      name: "readIdbProjectTasks",
      args: {},
      *handler() {
        return yield* selectFrom(tasksTable, "byProjectRank").where((q) =>
          q.eq("projectId", "project-1"),
        );
      },
    });

    try {
      const db = await createDB({ debug: logIdbDriverDebugEvent });
      await execAsync(db.loadTables([tasksTable]));
      await execAsync(
        db.insert(tasksTable, [
          { id: "task-1", title: "First", projectId: "project-1", rank: 1 },
        ]),
      );

      await selectAsync(db, { selector: selector, args: {} });

      const messages = logSpy.mock.calls.map(([message]) => String(message));
      expect(
        messages.some((message) =>
          /IDB transaction start .* tx \d+ .* selector readIdbProjectTasks .* mode readonly/.test(
            message,
          ),
        ),
      ).toBe(true);
      expect(
        messages.some((message) =>
          /IDB scan .* tx \d+ .* selector readIdbProjectTasks .* table idbTasks .* using index byProjectRank .* 1 rows/.test(
            message,
          ),
        ),
      ).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("includes action context and transaction ids in write logs", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const createIdbTask = action({
      name: "createIdbTask",
      args: {},
      *handler() {
        yield* insert(tasksTable, [
          { id: "task-1", title: "First", projectId: "project-1", rank: 1 },
        ]);
      },
    });

    try {
      const db = await createDB({ debug: logIdbDriverDebugEvent });
      await execAsync(db.loadTables([tasksTable]));

      await asyncDispatch(db, createIdbTask({}));

      const messages = logSpy.mock.calls.map(([message]) => String(message));
      expect(
        messages.some((message) =>
          /IDB transaction start .* tx \d+ .* action createIdbTask .* mode readwrite/.test(
            message,
          ),
        ),
      ).toBe(true);
      expect(
        messages.some((message) =>
          /IDB insert .* tx \d+ .* action createIdbTask .* table idbTasks .* 1 rows/.test(
            message,
          ),
        ),
      ).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("shares an active readonly transaction across concurrent selector runs", async () => {
    const db = await createDB();
    await execAsync(db.loadTables([tasksTable]));
    await execAsync(
      db.insert(tasksTable, [
        {
          id: "task-1",
          title: "First",
          projectId: "project-1",
          rank: 1,
        },
      ]),
    );

    const originalTransaction = IDBDatabase.prototype.transaction;
    const readonlyTransactions: IDBTransaction[] = [];
    const txSpy = vi
      .spyOn(IDBDatabase.prototype, "transaction")
      .mockImplementation(function (
        this: IDBDatabase,
        storeNames: string | string[],
        mode?: IDBTransactionMode,
        options?: IDBTransactionOptions,
      ) {
        const tx = originalTransaction.call(this, storeNames, mode, options);
        if (mode === "readonly") {
          readonlyTransactions.push(tx);
        }
        return tx;
      });

    const readProjectTasks = createSelector()({
      name: "readProjectTasks",
      args: {},
      *handler() {
        return yield* selectFrom(tasksTable, "byProjectRank").where((q) =>
          q.eq("projectId", "project-1"),
        );
      },
    });

    try {
      await Promise.all([
        selectAsync(db, { selector: readProjectTasks, args: {} }),
        selectAsync(db, { selector: readProjectTasks, args: {} }),
      ]);

      expect(readonlyTransactions).toHaveLength(1);
    } finally {
      txSpy.mockRestore();
    }
  });

  it("reuses one scoped readonly transaction across scans in one selector", async () => {
    const db = await createDB();
    await execAsync(db.loadTables([tasksTable]));
    await execAsync(
      db.insert(tasksTable, [
        {
          id: "task-1",
          title: "First",
          projectId: "project-1",
          rank: 1,
        },
        {
          id: "task-2",
          title: "Second",
          projectId: "project-1",
          rank: 2,
        },
      ]),
    );

    const originalTransaction = IDBDatabase.prototype.transaction;
    const readonlyTransactions: IDBTransaction[] = [];
    const txSpy = vi
      .spyOn(IDBDatabase.prototype, "transaction")
      .mockImplementation(function (
        this: IDBDatabase,
        storeNames: string | string[],
        mode?: IDBTransactionMode,
        options?: IDBTransactionOptions,
      ) {
        const tx = originalTransaction.call(this, storeNames, mode, options);
        if (mode === "readonly") {
          readonlyTransactions.push(tx);
        }
        return tx;
      });

    try {
      const result = await readOnce(db, function* () {
        const byProject = yield* selectFrom(tasksTable, "byProjectRank")
          .where((q) => q.eq("projectId", "project-1"))
          .order("asc");
        const byTitle = yield* selectFrom(tasksTable, "byTitle").where((q) =>
          q.eq("title", "Second"),
        );

        return { byProject, byTitle };
      });

      expect(result.byProject.map((row) => row.id)).toEqual([
        "task-1",
        "task-2",
      ]);
      expect(result.byTitle.map((row) => row.id)).toEqual(["task-2"]);

      const readonlyCalls = txSpy.mock.calls.filter(
        ([, mode]) => mode === "readonly",
      );
      expect(readonlyCalls).toHaveLength(1);
      expect(readonlyCalls[0]?.[0]).toEqual(["hyperdb:idbTasks"]);
      expect(readonlyTransactions).toHaveLength(1);
    } finally {
      txSpy.mockRestore();
    }
  });

  it("retries and logs when a scoped readonly transaction is no longer active", async () => {
    const db = await createDB({ debug: logIdbDriverDebugEvent });
    await execAsync(db.loadTables([tasksTable]));
    await execAsync(
      db.insert(tasksTable, [
        {
          id: "task-1",
          title: "First",
          projectId: "project-1",
          rank: 1,
        },
      ]),
    );

    const getAllRecordsSpy = spyOnGetAllRecords(IDBIndex.prototype);
    const getAllSpy = getAllRecordsSpy
      ? undefined
      : vi.spyOn(IDBIndex.prototype, "getAll");
    const txSpy = vi.spyOn(IDBDatabase.prototype, "transaction");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const inactiveError = new DOMException(
      "The transaction is not active.",
      "TransactionInactiveError",
    );

    try {
      if (getAllRecordsSpy) {
        getAllRecordsSpy.mockImplementationOnce(() => {
          throw inactiveError;
        });
      } else {
        getAllSpy?.mockImplementationOnce(() => {
          throw inactiveError;
        });
      }

      await expect(
        readOnce(db, function* () {
          return yield* selectFrom(tasksTable, "byProjectRank").where((q) =>
            q.eq("projectId", "project-1"),
          );
        }),
      ).resolves.toEqual([
        {
          id: "task-1",
          title: "First",
          projectId: "project-1",
          rank: 1,
        },
      ]);

      expect(
        txSpy.mock.calls.filter(([, mode]) => mode === "readonly").length,
      ).toBeGreaterThanOrEqual(2);
      expect(
        logSpy.mock.calls
          .map(([message]) => String(message))
          .some((message) =>
            /IDB transaction reopen .* mode readonly/.test(message),
          ),
      ).toBe(true);
    } finally {
      getAllRecordsSpy?.mockRestore();
      getAllSpy?.mockRestore();
      txSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it.each([
    [
      "Chrome finished transaction message",
      "Failed to execute 'objectStore' on 'IDBTransaction': The transaction has finished.",
    ],
    [
      "Firefox committing-or-done transaction message",
      "IDBTransaction.objectStore: Transaction is already committing or done.",
    ],
  ])(
    "retries when opening an object store sees a finished readonly transaction: %s",
    async (_browserCase, message) => {
      const debug = vi.fn();
      const db = await createDB({ debug });
      await execAsync(db.loadTables([tasksTable]));
      await execAsync(
        db.insert(tasksTable, [
          {
            id: "task-1",
            title: "First",
            projectId: "project-1",
            rank: 1,
          },
        ]),
      );

      const objectStoreSpy = vi.spyOn(IDBTransaction.prototype, "objectStore");
      const txSpy = vi.spyOn(IDBDatabase.prototype, "transaction");
      const finishedError = new DOMException(message, "InvalidStateError");

      try {
        objectStoreSpy.mockImplementationOnce(() => {
          throw finishedError;
        });

        await expect(
          readOnce(db, function* () {
            return yield* selectFrom(tasksTable, "byProjectRank").where((q) =>
              q.eq("projectId", "project-1"),
            );
          }),
        ).resolves.toEqual([
          {
            id: "task-1",
            title: "First",
            projectId: "project-1",
            rank: 1,
          },
        ]);

        expect(
          txSpy.mock.calls.filter(([, mode]) => mode === "readonly").length,
        ).toBeGreaterThanOrEqual(2);
        expect(
          debug.mock.calls.some(
            ([event]) =>
              event.operation === "transaction reopen" &&
              event.mode === "readonly",
          ),
        ).toBe(true);
        expect(
          debug.mock.calls.some(
            ([event]) => event.operation === "scan" && event.status === "error",
          ),
        ).toBe(false);
      } finally {
        objectStoreSpy.mockRestore();
        txSpy.mockRestore();
      }
    },
  );

  it("keeps a shared readonly transaction alive for other scans when one reopens", async () => {
    const db = await createDB();
    await execAsync(db.loadTables([tasksTable]));
    const task = {
      id: "task-1",
      title: "First",
      projectId: "project-1",
      rank: 1,
    };
    await execAsync(db.insert(tasksTable, [task]));

    const method =
      "getAllRecords" in IDBIndex.prototype ? "getAllRecords" : "getAll";
    const original = (
      IDBIndex.prototype as unknown as Record<
        string,
        (...args: unknown[]) => IDBRequest
      >
    )[method]!;
    const spy = vi.spyOn(
      IDBIndex.prototype as unknown as Record<
        string,
        (...args: unknown[]) => IDBRequest
      >,
      method,
    );
    let calls = 0;
    spy.mockImplementation(function (this: IDBIndex, ...args: unknown[]) {
      calls++;
      // The second scan starts while the first one's request is pending.
      if (calls === 2) {
        throw new DOMException(
          "The transaction is not active.",
          "TransactionInactiveError",
        );
      }
      return original.apply(this, args);
    });
    const scan = async () => {
      const tx = await execAsync(db.beginTx("readonly"));
      try {
        return await execAsync(
          tx.intervalScan(tasksTable, "byProjectRank", [
            { eq: [{ col: "projectId", val: "project-1" }] },
          ]),
        );
      } finally {
        await execAsync(tx.rollback());
      }
    };

    try {
      await expect(Promise.all([scan(), scan()])).resolves.toEqual([
        [task],
        [task],
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not open an IDB readonly transaction for cached HybridDB reads", async () => {
    const dbName = uniqueTestDBName("hyperdb-idb-driver");
    await deleteDatabase(dbName);

    const primaryDriver = await openIndexedDBDriver(dbName);
    const primary = new DB(primaryDriver);
    const cache = new DB(new BptreeInmemDriver());
    const hybrid = new HybridDB(primary, cache);

    await execAsync(hybrid.loadTables([tasksTable]));
    await execAsync(
      primary.insert(tasksTable, [
        {
          id: "task-1",
          title: "First",
          projectId: "project-1",
          rank: 1,
        },
      ]),
    );

    const readProjectTasks = createSelector()({
      name: "readHybridProjectTasks",
      args: {},
      *handler() {
        return yield* selectFrom(tasksTable, "byProjectRank").where((q) =>
          q.eq("projectId", "project-1"),
        );
      },
    });

    await expect(
      selectAsync(hybrid, { selector: readProjectTasks, args: {} }),
    ).resolves.toEqual([
      {
        id: "task-1",
        title: "First",
        projectId: "project-1",
        rank: 1,
      },
    ]);

    const txSpy = vi.spyOn(IDBDatabase.prototype, "transaction");

    try {
      await expect(
        selectAsync(hybrid, { selector: readProjectTasks, args: {} }),
      ).resolves.toEqual([
        {
          id: "task-1",
          title: "First",
          projectId: "project-1",
          rank: 1,
        },
      ]);

      expect(
        txSpy.mock.calls.filter(([, mode]) => mode === "readonly"),
      ).toHaveLength(0);
    } finally {
      txSpy.mockRestore();
      primaryDriver.close();
      await deleteDatabase(dbName);
    }
  });

  it("uses batched covering reads for indexed scans", async () => {
    const db = await createDB();
    await execAsync(db.loadTables([tasksTable]));

    const first = {
      id: "task-1",
      title: "First",
      projectId: "project-1",
      rank: 2,
    };
    const second = {
      id: "task-2",
      title: "Second",
      projectId: "project-1",
      rank: 1,
    };
    await execAsync(db.insert(tasksTable, [first, second]));

    const getAllRecordsSpy = spyOnGetAllRecords(IDBIndex.prototype);
    const indexGetAllSpy = vi.spyOn(IDBIndex.prototype, "getAll");
    const getSpy = vi.spyOn(IDBObjectStore.prototype, "get");
    const storeOpenCursorSpy = vi.spyOn(IDBObjectStore.prototype, "openCursor");
    const indexOpenCursorSpy = vi.spyOn(IDBIndex.prototype, "openCursor");

    try {
      await expect(
        execAsync(
          db.intervalScan(tasksTable, "byProjectRank", [
            { eq: [{ col: "projectId", val: "project-1" }] },
          ]),
        ),
      ).resolves.toEqual([second, first]);

      expect(
        (getAllRecordsSpy?.mock.calls.length ?? 0) +
          indexGetAllSpy.mock.calls.length,
      ).toBeGreaterThan(0);
      expect(getSpy).not.toHaveBeenCalled();
      expect(storeOpenCursorSpy).not.toHaveBeenCalled();
      expect(indexOpenCursorSpy).not.toHaveBeenCalled();
    } finally {
      getAllRecordsSpy?.mockRestore();
      indexGetAllSpy.mockRestore();
      getSpy.mockRestore();
      storeOpenCursorSpy.mockRestore();
      indexOpenCursorSpy.mockRestore();
    }
  });

  it("scans a full B-tree id index in id order", async () => {
    // Full scans need a B-tree over id; byId is an exact-match uniqhash.
    const scannableTasksTable = defineTable("idbScannableTasks", {
      id: v.string(),
      title: v.string(),
      projectId: v.string(),
      rank: v.number(),
    }).index("byIds", ["id"]);
    const db = await createDB();
    await execAsync(db.loadTables([scannableTasksTable]));

    const first = {
      id: "task-1",
      title: "First",
      projectId: "project-1",
      rank: 2,
    };
    const second = {
      id: "task-2",
      title: "Second",
      projectId: "project-1",
      rank: 1,
    };
    await execAsync(db.insert(scannableTasksTable, [second, first]));

    await expect(
      execAsync(db.intervalScan(scannableTasksTable, "byIds", [{}])),
    ).resolves.toEqual([first, second]);
  });

  it("uses primary-key get for exact id-index scans", async () => {
    const db = await createDB();
    await execAsync(db.loadTables([tasksTable]));

    const first = {
      id: "task-1",
      title: "First",
      projectId: "project-1",
      rank: 2,
    };
    const second = {
      id: "task-2",
      title: "Second",
      projectId: "project-1",
      rank: 1,
    };
    await execAsync(db.insert(tasksTable, [first, second]));

    const getSpy = vi.spyOn(IDBObjectStore.prototype, "get");
    const indexGetAllSpy = vi.spyOn(IDBIndex.prototype, "getAll");

    try {
      await expect(
        execAsync(
          db.intervalScan(tasksTable, "byId", [
            { eq: [{ col: "id", val: "task-2" }] },
          ]),
        ),
      ).resolves.toEqual([second]);

      expect(getSpy).toHaveBeenCalledWith("task-2");
      expect(indexGetAllSpy).not.toHaveBeenCalled();
    } finally {
      getSpy.mockRestore();
      indexGetAllSpy.mockRestore();
    }
  });

  it("validates and deduplicates primary-key equality scans", async () => {
    const db = await createDB();
    await execAsync(db.loadTables([tasksTable]));
    const task = {
      id: "task-1",
      title: "First",
      projectId: "project-1",
      rank: 1,
    };
    await execAsync(db.insert(tasksTable, [task]));

    await expect(
      execAsync(
        db.intervalScan(tasksTable, "byId", [
          { eq: [{ col: "id", val: "task-1" }] },
          { eq: [{ col: "id", val: "task-1" }] },
        ]),
      ),
    ).resolves.toEqual([task]);
    await expect(
      execAsync(
        db.driver.intervalScan(
          tasksTable.tableName,
          "byId",
          [{ eq: [{ col: "title", val: "First" }] }],
          {},
        ),
      ),
    ).rejects.toThrow("Column 'title' not found in index");
    await expect(
      execAsync(
        db.intervalScan(tasksTable, "byId", [{ eq: [{ col: "id", val: 1 }] }]),
      ),
    ).rejects.toThrow("Primary-key index byId requires string IDs");
    await expect(
      execAsync(db.intervalScan(tasksTable, "byId", [{}])),
    ).rejects.toThrow("Hash index should have equality conditions");
    // DB.intervalScan rejects contradictory clauses itself, so hit the driver.
    await expect(
      execAsync(
        db.driver.intervalScan(
          tasksTable.tableName,
          "byId",
          [
            {
              eq: [{ col: "id", val: "task-1" }],
              gt: [{ col: "id", val: "task-1" }],
            },
          ],
          {},
        ),
      ),
    ).rejects.toThrow("Conflicting conditions for column 'id'");
    await expect(
      execAsync(
        db.driver.intervalScan(
          tasksTable.tableName,
          "byId",
          [{ gt: [{ col: "id", val: "task-1" }] }],
          {},
        ),
      ),
    ).rejects.toThrow("Hash index doesn't support range conditions");
    // Matching inclusive bounds are an exact lookup.
    await expect(
      execAsync(
        db.driver.intervalScan(
          tasksTable.tableName,
          "byId",
          [
            {
              gte: [{ col: "id", val: "task-1" }],
              lte: [{ col: "id", val: "task-1" }],
            },
          ],
          {},
        ),
      ),
    ).resolves.toEqual([task]);
    await expect(
      execAsync(
        db.driver.intervalScan(tasksTable.tableName, "missing", [{}], {}),
      ),
    ).rejects.toSatisfy((error) => isHyperDBError(error, "INDEX_NOT_FOUND"));
  });

  it("reports duplicate ids as DuplicateIdError and keeps unique-index errors", async () => {
    const usersTable = defineTable("idbUniqueUsers", {
      id: v.string(),
      email: v.string(),
    }).index("byEmail", ["email"], { type: "uniqhash" });
    const db = await createDB();
    await execAsync(db.loadTables([usersTable]));
    await execAsync(db.insert(usersTable, [{ id: "a", email: "a@x" }]));

    await expect(
      execAsync(db.insert(usersTable, [{ id: "a", email: "other@x" }])),
    ).rejects.toBeInstanceOf(DuplicateIdError);

    let caught: unknown;
    try {
      await execAsync(db.insert(usersTable, [{ id: "b", email: "a@x" }]));
    } catch (error) {
      caught = error;
    }
    expect(caught).not.toBeInstanceOf(DuplicateIdError);
    expect((caught as Error).name).toBe("ConstraintError");
  });

  it("rolls back duplicate insert batches without stale index entries", async () => {
    const db = await createDB();
    await execAsync(db.loadTables([tasksTable]));

    await execAsync(
      db.insert(tasksTable, [
        { id: "task-1", title: "Initial", projectId: "project-1", rank: 1 },
      ]),
    );

    await expect(
      execAsync(
        db.insert(tasksTable, [
          { id: "task-2", title: "Second", projectId: "project-1", rank: 2 },
          { id: "task-1", title: "Duplicate", projectId: "project-1", rank: 3 },
        ]),
      ),
    ).rejects.toThrow(/constraint|duplicate|exists/i);

    expect(
      await execAsync(
        db.intervalScan(tasksTable, "byProjectRank", [
          { eq: [{ col: "projectId", val: "project-1" }] },
        ]),
      ),
    ).toEqual([
      { id: "task-1", title: "Initial", projectId: "project-1", rank: 1 },
    ]);
  });

  it("rebuilds index entries when loaded table definitions change", async () => {
    const db = await createDB();
    await execAsync(db.loadTables([reloadTableV1]));
    await execAsync(db.insert(reloadTableV1, [{ id: "row-1", title: "A" }]));

    await execAsync(db.loadTables([reloadTableV2]));

    expect(
      await execAsync(
        db.intervalScan(reloadTableV2, "byTitle", [
          { eq: [{ col: "title", val: "A" }] },
        ]),
      ),
    ).toEqual([{ id: "row-1", title: "A" }]);
  });

  it("resets old side-table IDB layout", async () => {
    const dbName = uniqueTestDBName("hyperdb-idb-driver");
    await deleteDatabase(dbName);

    const oldDb = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(dbName, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore("rows", { keyPath: ["tableName", "id"] });
        db.createObjectStore("indexEntries", {
          keyPath: ["tableName", "indexName", "sortKey", "id"],
        });
        db.createObjectStore("tableMetadata", { keyPath: "tableName" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(request.error ?? new Error("Failed to create old IDB layout"));
    });
    oldDb.close();

    const driver = await openIndexedDBDriver(dbName);
    const db = new DB(driver);
    await execAsync(db.loadTables([tasksTable]));

    expect(
      await execAsync(db.intervalScan(tasksTable, "byProjectRank", [{}])),
    ).toEqual([]);
    driver.close();

    const rawDb = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(dbName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(request.error ?? new Error("Failed to inspect reset layout"));
    });

    try {
      expect(rawDb.objectStoreNames.contains("rows")).toBe(false);
      expect(rawDb.objectStoreNames.contains("indexEntries")).toBe(false);
      expect(rawDb.objectStoreNames.contains("hyperdb:idbTasks")).toBe(true);
    } finally {
      rawDb.close();
      await deleteDatabase(dbName);
    }
  });

  it("skips index rebuild when table definitions match after reopen", async () => {
    const dbName = uniqueTestDBName("hyperdb-idb-driver");
    await deleteDatabase(dbName);

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let firstDriver:
      | Awaited<ReturnType<typeof openIndexedDBDriver>>
      | undefined;
    let secondDriver:
      | Awaited<ReturnType<typeof openIndexedDBDriver>>
      | undefined;

    try {
      firstDriver = await openIndexedDBDriver(dbName);
      const firstDb = new DB(firstDriver);
      await execAsync(firstDb.loadTables([tasksTable]));
      const first = {
        id: "task-1",
        title: "First",
        projectId: "project-1",
        rank: 1,
      };
      await execAsync(firstDb.insert(tasksTable, [first]));
      firstDriver.close();

      logSpy.mockClear();

      secondDriver = await openIndexedDBDriver(dbName);
      const secondDb = new DB(secondDriver);
      await execAsync(secondDb.loadTables([tasksTable]));

      const messages = logSpy.mock.calls.map(([message]) => String(message));
      expect(
        messages.some((message) =>
          /IDB rebuild indexes .* table idbTasks/.test(message),
        ),
      ).toBe(false);
      expect(
        await execAsync(
          secondDb.intervalScan(tasksTable, "byProjectRank", [
            { eq: [{ col: "projectId", val: "project-1" }] },
          ]),
        ),
      ).toEqual([first]);
    } finally {
      firstDriver?.close();
      secondDriver?.close();
      logSpy.mockRestore();
      await deleteDatabase(dbName);
    }
  });

  it("invalidates old connections when a newer IDB version opens", async () => {
    const dbName = uniqueTestDBName("hyperdb-idb-driver");
    await deleteDatabase(dbName);

    const versionChanges: IDBVersionChangeEvent[] = [];
    const oldDriver = await openIndexedDBDriver(dbName, {
      version: 1,
      onVersionChange: (event) => versionChanges.push(event),
    });
    const oldDb = new DB(oldDriver);
    await execAsync(oldDb.loadTables([reloadTableV1]));
    await execAsync(oldDb.insert(reloadTableV1, [{ id: "row-1", title: "A" }]));

    const newDriver = await openIndexedDBDriver(dbName, { version: 3 });
    const newDb = new DB(newDriver);
    await execAsync(newDb.loadTables([reloadTableV2]));

    expect(versionChanges).toHaveLength(1);
    await expect(
      execAsync(oldDb.upsert(reloadTableV1, [{ id: "row-1", title: "Stale" }])),
    ).rejects.toThrow(/stale.*reopen/i);

    await execAsync(
      newDb.upsert(reloadTableV2, [{ id: "row-1", title: "Fresh" }]),
    );

    expect(
      await execAsync(
        newDb.intervalScan(reloadTableV2, "byTitle", [
          { eq: [{ col: "title", val: "Fresh" }] },
        ]),
      ),
    ).toEqual([{ id: "row-1", title: "Fresh" }]);
  });

  it("supports generator-scoped commit and rollback transactions", async () => {
    const db = await createDB();
    await execAsync(db.loadTables([tasksTable]));

    function* rollbackProgram(target: HyperDB) {
      const tx = yield* target.beginTx();
      yield* tx.insert(tasksTable, [
        { id: "rollback", title: "Rollback", projectId: "project-1", rank: 1 },
      ]);
      yield* tx.rollback();
    }

    await execAsync(rollbackProgram(db));
    expect(
      await execAsync(
        db.intervalScan(tasksTable, "byTitle", [
          { eq: [{ col: "title", val: "Rollback" }] },
        ]),
      ),
    ).toEqual([]);

    const createTask = action({
      name: "idbCreateTask",
      args: {},
      handler: function* () {
        yield* insert(tasksTable, [
          { id: "commit", title: "Commit", projectId: "project-1", rank: 2 },
        ]);
        return yield* selectFrom(tasksTable, "byTitle").where((q) =>
          q.eq("title", "Commit"),
        );
      },
    });

    expect(await asyncDispatch(db, createTask({}))).toEqual([
      { id: "commit", title: "Commit", projectId: "project-1", rank: 2 },
    ]);
  });

  it("uses relaxed durability by default and allows overrides", async () => {
    const relaxedDbName = uniqueTestDBName("hyperdb-idb-driver");
    await deleteDatabase(relaxedDbName);
    const strictDbName = uniqueTestDBName("hyperdb-idb-driver");
    await deleteDatabase(strictDbName);

    const txSpy = vi.spyOn(IDBDatabase.prototype, "transaction");

    try {
      const relaxedDb = new DB(await openIndexedDBDriver(relaxedDbName));
      await execAsync(relaxedDb.loadTables([tasksTable]));
      await execAsync(
        relaxedDb.insert(tasksTable, [
          { id: "task-1", title: "First", projectId: "project-1", rank: 1 },
        ]),
      );

      expect(
        txSpy.mock.calls.some(
          ([, mode, options]) =>
            mode === "readwrite" &&
            (options as IDBTransactionOptions | undefined)?.durability ===
              "relaxed",
        ),
      ).toBe(true);

      txSpy.mockClear();

      const strictDb = new DB(
        await openIndexedDBDriver(strictDbName, { durability: "strict" }),
      );
      await execAsync(strictDb.loadTables([tasksTable]));
      await execAsync(
        strictDb.insert(tasksTable, [
          { id: "task-1", title: "First", projectId: "project-1", rank: 1 },
        ]),
      );

      expect(
        txSpy.mock.calls.some(
          ([, mode, options]) =>
            mode === "readwrite" &&
            (options as IDBTransactionOptions | undefined)?.durability ===
              "strict",
        ),
      ).toBe(true);
    } finally {
      txSpy.mockRestore();
      await deleteDatabase(relaxedDbName);
      await deleteDatabase(strictDbName);
    }
  });
});
