import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { DB, execSync, SubscribableDB } from "@will-be-done/hyperdb";
import { BptreeInmemDriver } from "@will-be-done/hyperdb/drivers/inmemory";
import {
  HyperDBDevtools,
  HyperDBDevtoolsPanel,
  formatCallTreeOperation,
  formatSelectQuery,
  formatTraceQueriedRowCount,
  getCallTreeOperationBadges,
  getCallTreeOperations,
  getMutationDisplay,
  getTraceActionCount,
  getTraceMutatedRowCount,
  getTraceQueriedRowCount,
  isFullyCachedTrace,
} from "./components";
import {
  beginSelectEvent,
  createTraceFrameMeta,
  endSelectEventSuccess,
  endTraceSuccess,
  getTraceDBInfo,
  hyperDBTraceStore,
  markTraceFrameCached,
  startRootTrace,
} from "@will-be-done/hyperdb/tracing";
import type { SelectCommandEvent } from "@will-be-done/hyperdb/tracing";
import type {
  MutationEvent,
  RootTrace,
  TraceFrame,
} from "@will-be-done/hyperdb/tracing";

const createDB = (dbName?: string): SubscribableDB => {
  const db = new SubscribableDB(new DB(new BptreeInmemDriver(), { dbName }));
  execSync(db.loadTables([]));
  return db;
};

const traceWithChild = ({
  id,
  name,
  childName,
  startedAt,
  dbId,
  dbLabel,
}: {
  id: string;
  name: string;
  childName: string;
  startedAt: number;
  dbId?: string;
  dbLabel?: string;
}): RootTrace => {
  const childFrame: TraceFrame = {
    id: `${id}-child`,
    parentId: `${id}-root`,
    kind: "selector",
    name: childName,
    arg: undefined,
    startedAt: startedAt + 1,
    durationMs: 2,
    status: "success",
    children: [],
    commandIds: [],
    mutationIds: [],
  };
  const rootFrame: TraceFrame = {
    id: `${id}-root`,
    kind: "action",
    name,
    arg: undefined,
    startedAt,
    durationMs: 5,
    status: "success",
    children: [childFrame],
    commandIds: [],
    mutationIds: [],
  };

  return {
    id,
    ...(dbId !== undefined ? { dbId } : {}),
    ...(dbLabel !== undefined ? { dbLabel } : {}),
    kind: "action",
    name,
    arg: undefined,
    startedAt,
    durationMs: 5,
    status: "success",
    frames: [rootFrame],
    commandEvents: [],
    mutationEvents: [],
  };
};

type HyperDBRegistryGlobal = typeof globalThis & {
  __hyperdb?: unknown;
};

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const resetRegistry = (): void => {
  delete (globalThis as HyperDBRegistryGlobal).__hyperdb;
};

const restoreGlobalFns: (() => void)[] = [];

const stubGlobal = (name: string, value: unknown) => {
  const hadOwnValue = Object.prototype.hasOwnProperty.call(globalThis, name);
  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, name);

  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    writable: true,
  });

  restoreGlobalFns.push(() => {
    if (hadOwnValue && previousDescriptor) {
      Object.defineProperty(globalThis, name, previousDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>)[name];
    }
  });
};

let deactivateTraceStore: (() => void) | undefined;

const activateTraceStore = (): void => {
  deactivateTraceStore?.();
  deactivateTraceStore = hyperDBTraceStore.activate();
};

const deactivateActivatedTraceStore = (): void => {
  deactivateTraceStore?.();
  deactivateTraceStore = undefined;
};

afterEach(() => {
  for (const restore of restoreGlobalFns.splice(0).reverse()) {
    restore();
  }
  resetRegistry();
  hyperDBTraceStore.clear();
  deactivateActivatedTraceStore();
});

describe("HyperDBDevtools", () => {
  it("renders the toggle and panel", () => {
    const html = renderToString(
      <HyperDBDevtools db={createDB()} initialIsOpen />,
    );

    expect(html).toContain("HDB");
    expect(html).toContain("HyperDB");
    expect(html).toContain("Clear");
  });

  it("renders selected trace details in the panel", async () => {
    activateTraceStore();
    const context = startRootTrace(
      createTraceFrameMeta("action", "sampleAction", { id: "task-1" }),
    )!;
    endTraceSuccess(context);
    hyperDBTraceStore.flushTraceCommits();
    deactivateActivatedTraceStore();

    const html = renderToString(<HyperDBDevtoolsPanel db={createDB()} />);

    expect(html).toContain("sampleAction");
    expect(html).toContain("Overview");
  });

  it("keeps the selected details tab when switching traces", async () => {
    const db = createDB("Trace tab test");
    const dbInfo = getTraceDBInfo(db);

    hyperDBTraceStore.addTrace(
      traceWithChild({
        id: "older-trace",
        name: "olderTrace",
        childName: "olderTraceChild",
        startedAt: 100,
        dbId: dbInfo.id,
        dbLabel: dbInfo.label,
      }),
    );
    hyperDBTraceStore.addTrace(
      traceWithChild({
        id: "newer-trace",
        name: "newerTrace",
        childName: "newerTraceChild",
        startedAt: 200,
        dbId: dbInfo.id,
        dbLabel: dbInfo.label,
      }),
    );
    const host = document.createElement("div");
    host.style.width = "1000px";
    host.style.height = "600px";
    document.body.append(host);
    const root = createRoot(host);
    const getDetailTab = (name: string): HTMLButtonElement => {
      const tab = Array.from(
        host.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ).find((element) => element.textContent === name);

      if (!tab) throw new Error(`Missing ${name} tab`);
      return tab;
    };
    const getButtonContaining = (text: string): HTMLButtonElement => {
      const button = Array.from(host.querySelectorAll("button")).find(
        (element) => element.textContent?.includes(text),
      );

      if (!button) throw new Error(`Missing button containing ${text}`);
      return button;
    };

    await act(async () => {
      root.render(<HyperDBDevtoolsPanel db={db} embedded />);
    });

    expect(getDetailTab("Overview").getAttribute("aria-selected")).toBe("true");

    await act(async () => {
      getDetailTab("Call Tree").click();
    });

    expect(getDetailTab("Call Tree").getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(host.textContent).toContain("@newerTraceChild");

    await act(async () => {
      getButtonContaining("olderTrace").click();
    });

    expect(getDetailTab("Call Tree").getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(host.textContent).toContain("@olderTraceChild");

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it("renders queried and mutated row totals in the trace list and overview", async () => {
    activateTraceStore();
    const context = startRootTrace(
      createTraceFrameMeta("selector", "largeSelector", undefined),
    )!;
    const event = beginSelectEvent(context, context.rootFrame, {
      tableName: "tasks",
      index: "byProject",
      where: [],
      bounds: [],
    });
    endSelectEventSuccess(context, event, [
      { id: "task-1" },
      { id: "task-2" },
      { id: "task-3" },
    ]);
    endTraceSuccess(context);
    hyperDBTraceStore.flushTraceCommits();
    deactivateActivatedTraceStore();

    const html = renderToString(<HyperDBDevtoolsPanel db={createDB()} />);

    expect(html).toContain("Rows queried");
    expect(html).toContain("Actions");
    expect(html).toContain("Rows mutated");
    expect(html).toContain("3 rows");
    expect(html).toContain("0 rows");
    expect(html).toContain("0 actions");
  });

  it("renders a cached label in the traces list for fully cached traces", async () => {
    activateTraceStore();
    const db = createDB();
    const context = startRootTrace(
      createTraceFrameMeta("selector", "cachedListSelector", {
        projectId: "project-1",
      }),
      hyperDBTraceStore,
      db,
    )!;
    markTraceFrameCached(context, context.rootFrame);
    endTraceSuccess(context);
    hyperDBTraceStore.flushTraceCommits();
    deactivateActivatedTraceStore();

    const trace = context.trace;
    const html = renderToString(<HyperDBDevtoolsPanel db={db} />);

    expect(isFullyCachedTrace(trace)).toBe(true);
    expect(html).toContain("cachedListSelector");
    expect(html).toContain("cached");
  });

  it("renders a database selector when traces come from multiple dbs", async () => {
    activateTraceStore();
    const firstDB = createDB();
    const secondDB = createDB();
    const firstContext = startRootTrace(
      createTraceFrameMeta("action", "firstDBAction", undefined),
      hyperDBTraceStore,
      firstDB,
    )!;
    endTraceSuccess(firstContext);
    const secondContext = startRootTrace(
      createTraceFrameMeta("selector", "secondDBSelector", undefined),
      hyperDBTraceStore,
      secondDB,
    )!;
    endTraceSuccess(secondContext);
    hyperDBTraceStore.flushTraceCommits();
    deactivateActivatedTraceStore();

    const html = renderToString(<HyperDBDevtoolsPanel db={firstDB} />);

    expect(html).toContain("<select");
    expect(html).toContain("<option");
    expect(html).toContain("firstDBAction");
    expect(html).not.toContain("secondDBSelector");
  });

  it("keeps the current database option when it has no traces", async () => {
    activateTraceStore();
    const firstDB = createDB();
    const secondDB = createDB();
    const secondContext = startRootTrace(
      createTraceFrameMeta("selector", "secondDBSelector", undefined),
      hyperDBTraceStore,
      secondDB,
    )!;
    endTraceSuccess(secondContext);
    hyperDBTraceStore.flushTraceCommits();
    deactivateActivatedTraceStore();

    const html = renderToString(<HyperDBDevtoolsPanel db={firstDB} />);

    expect(html).toContain("<select");
    expect(html.match(/<option/g)).toHaveLength(2);
    expect(html).toContain("No traces");
    expect(html).not.toContain("secondDBSelector");
  });

  it("uses dbName as the database selector label when provided", async () => {
    activateTraceStore();
    const namedDB = createDB("Local todos");
    const fallbackDB = createDB();
    const namedContext = startRootTrace(
      createTraceFrameMeta("action", "namedDBAction", undefined),
      hyperDBTraceStore,
      namedDB,
    )!;
    endTraceSuccess(namedContext);
    const fallbackContext = startRootTrace(
      createTraceFrameMeta("selector", "fallbackDBSelector", undefined),
      hyperDBTraceStore,
      fallbackDB,
    )!;
    endTraceSuccess(fallbackContext);
    hyperDBTraceStore.flushTraceCommits();
    deactivateActivatedTraceStore();

    const html = renderToString(<HyperDBDevtoolsPanel db={namedDB} />);

    expect(html).toContain("Local todos");
    expect(html).toMatch(/DB \d+/);
    expect(html).toContain("namedDBAction");
    expect(html).not.toContain("fallbackDBSelector");
  });

  it("renders discovered DB labels when no db prop is provided", () => {
    createDB("Local todos");
    createDB("Remote archive");

    const html = renderToString(<HyperDBDevtoolsPanel />);

    expect(html).toContain("<select");
    expect(html).toContain("Local todos");
    expect(html).toContain("Remote archive");
  });

  it("updates discovered DB options after registry notifications", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<HyperDBDevtoolsPanel />);
    });

    expect(host.innerHTML).not.toContain("Late local");

    await act(async () => {
      createDB("Late local");
      createDB("Late remote");
      await Promise.resolve();
    });

    expect(host.innerHTML).toContain("Late local");
    expect(host.innerHTML).toContain("Late remote");

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it("drops closed DBs without traces from discovered DB options", async () => {
    activateTraceStore();
    const openDB = createDB("Open DB");
    const closedDB = createDB("Closed DB");
    const tracedClosedDB = createDB("Traced closed DB");
    const tracedContext = startRootTrace(
      createTraceFrameMeta("selector", "tracedClosedSelector", undefined),
      hyperDBTraceStore,
      tracedClosedDB,
    )!;
    endTraceSuccess(tracedContext);
    hyperDBTraceStore.flushTraceCommits();
    deactivateActivatedTraceStore();

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<HyperDBDevtoolsPanel />);
    });

    expect(host.innerHTML).toContain("Open DB");
    expect(host.innerHTML).toContain("Closed DB");
    expect(host.innerHTML).toContain("Traced closed DB");

    await act(async () => {
      execSync(closedDB.close());
      execSync(tracedClosedDB.close());
      await Promise.resolve();
    });

    expect(host.innerHTML).toContain("Open DB");
    expect(host.innerHTML).not.toContain(">Closed DB<");
    expect(host.innerHTML).toContain("Traced closed DB");

    await act(async () => {
      root.unmount();
    });
    host.remove();
    execSync(openDB.close());
  });

  it("shows only traces that awaited or read storage with Only not in-mem", () => {
    activateTraceStore();
    const db = createDB();
    const awaited = startRootTrace(
      createTraceFrameMeta("action", "awaitedAction", undefined),
      hyperDBTraceStore,
      db,
    )!;
    awaited.trace.awaited = { op: "select", tableName: "tasks" };
    endTraceSuccess(awaited);
    endTraceSuccess(
      startRootTrace(
        createTraceFrameMeta("action", "instantAction", undefined),
        hyperDBTraceStore,
        db,
      )!,
    );
    hyperDBTraceStore.flushTraceCommits();
    deactivateActivatedTraceStore();
    localStorage.setItem("hyperdb-devtools-not-in-mem", "true");
    restoreGlobalFns.push(() =>
      localStorage.removeItem("hyperdb-devtools-not-in-mem"),
    );

    const html = renderToString(<HyperDBDevtoolsPanel db={db} />);

    expect(html).toContain("awaitedAction");
    expect(html).toContain("Waited on storage, a lock, or an async commit");
    expect(html).not.toContain("instantAction");
  });

  it("restores the chosen database once it registers after a reload", async () => {
    localStorage.setItem(
      "hyperdb-devtools-selected-db",
      JSON.stringify({ label: "Twin", ordinal: 1 }),
    );
    restoreGlobalFns.push(() =>
      localStorage.removeItem("hyperdb-devtools-selected-db"),
    );
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<HyperDBDevtoolsPanel />);
    });

    let secondTwin: SubscribableDB | undefined;
    await act(async () => {
      createDB("Other");
      createDB("Twin");
      secondTwin = createDB("Twin");
      await Promise.resolve();
    });

    const select = host.querySelector("select")!;
    expect(select.value).toBe(secondTwin!.getId());

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it.each([
    {
      scenario: "the selected database has the newest trace",
      closeFirst: false,
    },
    {
      scenario: "another database closes with retained traces",
      closeFirst: true,
    },
  ])("restores a same-name database when $scenario", async ({ closeFirst }) => {
    const first = createDB("Twin");
    const second = createDB("Twin");
    localStorage.setItem(
      "hyperdb-devtools-selected-db",
      JSON.stringify({
        label: "Twin",
        ordinal: 1,
        ...(closeFirst && { id: second.getId() }),
      }),
    );
    restoreGlobalFns.push(() =>
      localStorage.removeItem("hyperdb-devtools-selected-db"),
    );
    activateTraceStore();
    for (const db of [first, second]) {
      endTraceSuccess(
        startRootTrace(
          createTraceFrameMeta("selector", "twinSelector", undefined),
          hyperDBTraceStore,
          db,
        )!,
      );
    }
    hyperDBTraceStore.flushTraceCommits();
    deactivateActivatedTraceStore();
    if (closeFirst) execSync(first.close());

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<HyperDBDevtoolsPanel db={first} />);
      });
      expect(host.querySelector("select")?.value).toBe(second.getId());
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("keeps an explicit db prop as the active database when others are discovered", () => {
    activateTraceStore();
    const explicitDB = createDB("Explicit DB");
    const discoveredDB = createDB("Discovered DB");
    const discoveredContext = startRootTrace(
      createTraceFrameMeta("selector", "discoveredSelector", undefined),
      hyperDBTraceStore,
      discoveredDB,
    )!;
    endTraceSuccess(discoveredContext);
    hyperDBTraceStore.flushTraceCommits();
    deactivateActivatedTraceStore();

    const html = renderToString(<HyperDBDevtoolsPanel db={explicitDB} />);

    expect(html).toContain("Explicit DB");
    expect(html).toContain("Discovered DB");
    expect(html).toContain("No traces");
    expect(html).not.toContain("discoveredSelector");
  });

  it("respects localStorage open state", () => {
    stubGlobal("localStorage", {
      getItem: () => "true",
      setItem: () => {},
    });

    const html = renderToString(
      <HyperDBDevtools db={createDB()} initialIsOpen={false} />,
    );

    expect(html).toContain("Close HyperDB Devtools");
    expect(html).toContain("Clear");
  });

  it("falls back when localStorage.getItem throws", () => {
    stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("fail");
      },
      setItem: () => {},
    });

    const html = renderToString(
      <HyperDBDevtools db={createDB()} initialIsOpen={false} />,
    );

    expect(html).toContain("Open HyperDB Devtools");
    expect(html).not.toContain("Clear");
  });

  it("renders the stored rows fetched sort field", () => {
    stubGlobal("localStorage", {
      getItem: (key: string) =>
        key === "hyperdb-devtools-sort-field" ? "rowsFetched" : null,
      setItem: () => {},
    });

    const html = renderToString(<HyperDBDevtoolsPanel db={createDB()} />);

    expect(html).toContain("rows fetched");
  });

  it("formats select events as SQL-like queries", () => {
    const event: SelectCommandEvent = {
      id: "cmd-1",
      frameId: "frame-1",
      kind: "select",
      tableName: "devtoolTasks",
      index: "projectState",
      where: [
        {
          eq: [{ col: "projectId", val: "project-1" }],
          gt: [],
          gte: [],
          lt: [],
          lte: [{ col: "title", val: "Bob's task" }],
        },
      ],
      bounds: [],
      limit: 5,
      order: "asc",
      startedAt: 0,
      status: "success",
      resultCount: 1,
    };

    expect(formatSelectQuery(event)).toBe(
      [
        "SELECT projectState",
        "FROM devtoolTasks",
        "WHERE projectId = 'project-1' AND title <= 'Bob''s task'",
        "ORDER BY projectState ASC",
        "LIMIT 5;",
      ].join("\n"),
    );
  });

  it("formats alternative where clauses as OR groups", () => {
    const event: SelectCommandEvent = {
      id: "cmd-1",
      frameId: "frame-1",
      kind: "select",
      tableName: "devtoolTasks",
      index: "projectState",
      where: [
        {
          eq: [{ col: "state", val: "todo" }],
          gt: [],
          gte: [],
          lt: [],
          lte: [],
        },
        {
          eq: [{ col: "state", val: "done" }],
          gt: [],
          gte: [],
          lt: [],
          lte: [],
        },
      ],
      bounds: [],
      startedAt: 0,
      status: "success",
    };

    expect(formatSelectQuery(event)).toBe(
      [
        "SELECT projectState",
        "FROM devtoolTasks",
        "WHERE (state = 'todo') OR (state = 'done');",
      ].join("\n"),
    );
  });

  it("shows inserted rows for insert mutations", () => {
    const rows = [{ id: "project-1" }, { id: "project-2" }];
    const event: MutationEvent = {
      id: "mutation-1",
      frameId: "frame-1",
      kind: "insert",
      tableName: "projects",
      rows,
      newValue: rows,
      startedAt: 100,
      status: "success",
    };

    expect(getMutationDisplay(event)).toEqual([
      { variant: "rows", label: "Inserted", total: 2, rows },
    ]);
  });

  it("shows deleted rows (or ids) for delete mutations", () => {
    const oldValue = [{ id: "project-1" }];
    const event: MutationEvent = {
      id: "mutation-1",
      frameId: "frame-1",
      kind: "delete",
      tableName: "projects",
      ids: ["project-1"],
      oldValue,
      startedAt: 100,
      status: "success",
    };

    expect(getMutationDisplay(event)).toEqual([
      { variant: "rows", label: "Deleted", total: 1, rows: oldValue },
    ]);
  });

  it("splits upserts into old/new updates and inserts", () => {
    const oldTask = { id: "task-1", state: "todo" };
    const updatedTask = { id: "task-1", state: "done" };
    const newTask = { id: "task-2", state: "todo" };
    const event: MutationEvent = {
      id: "mutation-1",
      frameId: "frame-1",
      kind: "upsert",
      tableName: "tasks",
      rows: [updatedTask, newTask],
      newValue: [updatedTask, newTask],
      oldValue: [oldTask],
      startedAt: 100,
      status: "success",
    };

    expect(getMutationDisplay(event)).toEqual([
      {
        variant: "updates",
        label: "Updated",
        total: 1,
        updates: [{ old: oldTask, new: updatedTask }],
      },
      { variant: "rows", label: "Inserted", total: 1, rows: [newTask] },
    ]);
  });

  it("limits mutation display rows and reports the omitted count", () => {
    const rows = Array.from({ length: 35 }, (_, index) => ({
      id: `project-${index}`,
    }));
    const event: MutationEvent = {
      id: "mutation-1",
      frameId: "frame-1",
      kind: "insert",
      tableName: "projects",
      rows,
      newValue: rows,
      startedAt: 100,
      status: "success",
    };

    const [section] = getMutationDisplay(event);

    expect(section.variant).toBe("rows");
    expect(section.total).toBe(35);
    expect(section.variant === "rows" && section.rows).toHaveLength(30);
    expect(section.preview).toEqual({ shown: 30, total: 35, omitted: 5 });
    expect(event.rows).toHaveLength(35);
  });

  it("aggregates queried, mutated, and action counts across a trace", () => {
    const rootFrame: TraceFrame = {
      id: "frame-1",
      kind: "action",
      name: "loadTasks",
      arg: undefined,
      startedAt: 100,
      status: "running",
      children: [
        {
          id: "frame-2",
          parentId: "frame-1",
          kind: "selector",
          name: "getTasks",
          arg: undefined,
          startedAt: 110,
          status: "running",
          children: [
            {
              id: "frame-3",
              parentId: "frame-2",
              kind: "action",
              name: "touchTask",
              arg: undefined,
              startedAt: 120,
              status: "running",
              children: [],
              commandIds: [],
              mutationIds: [],
            },
          ],
          commandIds: [],
          mutationIds: [],
        },
      ],
      commandIds: [],
      mutationIds: [],
    };
    const trace: RootTrace = {
      id: "trace-1",
      kind: "action",
      name: "loadTasks",
      arg: undefined,
      startedAt: 100,
      status: "running",
      frames: [rootFrame],
      commandEvents: [
        {
          id: "cmd-1",
          frameId: "frame-1",
          kind: "select",
          tableName: "tasks",
          index: "byProject",
          where: [],
          bounds: [],
          startedAt: 110,
          status: "success",
          resultCount: 3,
        },
        {
          id: "cmd-2",
          frameId: "frame-1",
          kind: "select",
          tableName: "comments",
          index: "byTask",
          where: [],
          bounds: [],
          startedAt: 120,
          status: "running",
        },
      ],
      mutationEvents: [
        {
          id: "mutation-1",
          frameId: "frame-3",
          kind: "insert",
          tableName: "tasks",
          rows: [{ id: "task-1" }, { id: "task-2" }],
          startedAt: 130,
          status: "success",
        },
        {
          id: "mutation-2",
          frameId: "frame-3",
          kind: "upsert",
          tableName: "tasks",
          newValue: [{ id: "task-3" }],
          startedAt: 140,
          status: "success",
        },
        {
          id: "mutation-3",
          frameId: "frame-3",
          kind: "delete",
          tableName: "tasks",
          ids: ["task-4"],
          startedAt: 150,
          status: "success",
        },
      ],
    };

    expect(getTraceQueriedRowCount(trace)).toBe(3);
    expect(formatTraceQueriedRowCount(trace)).toBe("3+");
    expect(getTraceActionCount(trace)).toBe(2);
    expect(getTraceMutatedRowCount(trace)).toBe(4);
  });

  it("orders call tree operations within a frame", () => {
    const rootFrame: TraceFrame = {
      id: "frame-1",
      kind: "action",
      name: "insertProject",
      arg: undefined,
      startedAt: 100,
      durationMs: 200,
      status: "success",
      children: [
        {
          id: "frame-4",
          parentId: "frame-1",
          kind: "action",
          name: "insertFirstTask",
          arg: undefined,
          startedAt: 140,
          durationMs: 50,
          status: "success",
          children: [],
          commandIds: [],
          mutationIds: [],
        },
      ],
      commandIds: ["cmd-2", "cmd-6"],
      mutationIds: ["mutation-3"],
    };

    const selectProject: SelectCommandEvent = {
      id: "cmd-2",
      frameId: "frame-1",
      kind: "select",
      tableName: "projects",
      index: "byId",
      where: [],
      bounds: [],
      startedAt: 110,
      durationMs: 50,
      status: "success",
      resultCount: 1,
    };
    const selectTasks: SelectCommandEvent = {
      id: "cmd-6",
      frameId: "frame-1",
      kind: "select",
      tableName: "tasks",
      index: "byProjectId",
      where: [],
      bounds: [],
      startedAt: 130,
      durationMs: 50,
      status: "success",
      resultCount: 2,
    };
    const insertProject: MutationEvent = {
      id: "mutation-3",
      frameId: "frame-1",
      kind: "insert",
      tableName: "projects",
      rows: [{ id: "project-1" }, { id: "project-2" }],
      startedAt: 120,
      durationMs: 50,
      status: "success",
    };
    const trace: RootTrace = {
      id: "trace-1",
      kind: "action",
      name: "insertProject",
      arg: undefined,
      startedAt: 100,
      durationMs: 200,
      status: "success",
      frames: [rootFrame],
      commandEvents: [selectTasks, selectProject],
      mutationEvents: [insertProject],
    };

    const operations = getCallTreeOperations(rootFrame, trace);

    expect(operations.map((operation) => operation.id)).toEqual([
      "cmd-2",
      "mutation-3",
      "cmd-6",
      "frame-4",
    ]);
    expect(operations.map(formatCallTreeOperation)).toEqual([
      "select projects.byId",
      "insert projects",
      "select tasks.byProjectId",
      "@insertFirstTask",
    ]);
    expect(operations.map(getCallTreeOperationBadges)).toEqual([
      [
        { text: "50ms", tone: "duration" },
        { text: "1 row", tone: "rows" },
      ],
      [
        { text: "50ms", tone: "duration" },
        { text: "2 rows", tone: "rows" },
      ],
      [
        { text: "50ms", tone: "duration" },
        { text: "2 rows", tone: "rows" },
      ],
      [{ text: "50ms", tone: "duration" }],
    ]);
  });

  it.each(["in-mem", "persist"] as const)(
    "adds a %s badge for HybridDB select sources",
    (source) => {
      const rootFrame: TraceFrame = {
        id: "frame-1",
        kind: "selector",
        name: "readTasks",
        arg: undefined,
        startedAt: 100,
        durationMs: 50,
        status: "success",
        children: [],
        commandIds: ["cmd-1"],
        mutationIds: [],
      };
      const selectEvent: SelectCommandEvent = {
        id: "cmd-1",
        frameId: "frame-1",
        kind: "select",
        tableName: "tasks",
        index: "byProject",
        where: [],
        bounds: [],
        startedAt: 110,
        durationMs: 7,
        status: "success",
        resultCount: 3,
        source,
      };
      const trace: RootTrace = {
        id: "trace-1",
        kind: "selector",
        name: "readTasks",
        arg: undefined,
        startedAt: 100,
        durationMs: 50,
        status: "success",
        frames: [rootFrame],
        commandEvents: [selectEvent],
        mutationEvents: [],
      };

      const [operation] = getCallTreeOperations(rootFrame, trace);

      expect(getCallTreeOperationBadges(operation!)).toEqual([
        { text: "7ms", tone: "duration" },
        { text: "3 rows", tone: "rows" },
        { text: source, tone: source },
      ]);
    },
  );

  it("keeps old select traces without source on the existing badge shape", () => {
    const rootFrame: TraceFrame = {
      id: "frame-1",
      kind: "selector",
      name: "readTasks",
      arg: undefined,
      startedAt: 100,
      durationMs: 50,
      status: "success",
      children: [],
      commandIds: ["cmd-1"],
      mutationIds: [],
    };
    const selectEvent: SelectCommandEvent = {
      id: "cmd-1",
      frameId: "frame-1",
      kind: "select",
      tableName: "tasks",
      index: "byProject",
      where: [],
      bounds: [],
      startedAt: 110,
      durationMs: 7,
      status: "success",
      resultCount: 3,
    };
    const trace: RootTrace = {
      id: "trace-1",
      kind: "selector",
      name: "readTasks",
      arg: undefined,
      startedAt: 100,
      durationMs: 50,
      status: "success",
      frames: [rootFrame],
      commandEvents: [selectEvent],
      mutationEvents: [],
    };

    const [operation] = getCallTreeOperations(rootFrame, trace);

    expect(getCallTreeOperationBadges(operation!)).toEqual([
      { text: "7ms", tone: "duration" },
      { text: "3 rows", tone: "rows" },
    ]);
  });

  it("adds a cached badge for memoized selector frames", () => {
    const cachedFrame: TraceFrame = {
      id: "frame-cached",
      kind: "selector",
      name: "cachedChild",
      arg: undefined,
      startedAt: 100,
      durationMs: 2,
      status: "success",
      cached: true,
      children: [],
      commandIds: [],
      mutationIds: [],
    };
    const rootFrame: TraceFrame = {
      id: "frame-root",
      kind: "selector",
      name: "parent",
      arg: undefined,
      startedAt: 90,
      durationMs: 5,
      status: "success",
      children: [cachedFrame],
      commandIds: [],
      mutationIds: [],
    };
    const trace: RootTrace = {
      id: "trace-cached",
      kind: "selector",
      name: "parent",
      arg: undefined,
      startedAt: 90,
      durationMs: 5,
      status: "success",
      frames: [rootFrame],
      commandEvents: [],
      mutationEvents: [],
    };

    const operations = getCallTreeOperations(rootFrame, trace);
    const cachedOperation = operations.find(
      (operation) =>
        operation.kind === "frame" && operation.frame.id === "frame-cached",
    )!;

    expect(getCallTreeOperationBadges(cachedOperation)).toEqual([
      { text: "2ms", tone: "duration" },
      { text: "cached", tone: "cached" },
    ]);
    // The label itself stays clean; the marker is a badge.
    expect(formatCallTreeOperation(cachedOperation)).toBe("@cachedChild");
  });
});
