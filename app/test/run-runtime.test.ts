import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BabelError } from "../../core/errors.ts";
import { buildEpub } from "../../core/test/corpus/build.ts";
import { loadMigrations, migrate, openDatabase } from "../main/db/open.ts";
import { createProject } from "../main/projects/create.ts";
import { configureEngineHost } from "../main/run/engine-host.ts";
import { projectCacheKey } from "../main/run/cache-key.ts";
import { makeRunRuntime } from "../main/run/runtime.ts";
import { enterState, statesOf, type StateRecord } from "../main/run/states.ts";
import type { EngineMessage, MessagePortLike, RunConfig } from "../shared/run.ts";

const composition = vi.hoisted(() => {
  let resolve: (result: unknown) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  return {
    next: () => new Promise<unknown>((done, fail) => { resolve = done; reject = fail; }),
    resolve: (result: unknown) => resolve(result),
    reject: (error: unknown) => reject(error),
  };
});

vi.mock("../main/compose.ts", () => ({
  composeEpub: () => composition.next(),
}));

/**
 * Every write the runtime makes to the history, watched without changing it.
 *
 * The mock calls through, so every other test still reads a true history. The
 * one test that watches needs to know whether a write happened at all, which
 * the rows cannot say: `leaveState` only touches rows still open, so a refused
 * write that lands on nothing leaves the history looking exactly like no
 * write.
 */
const stateWrites = vi.hoisted(() => ({ leaveState: vi.fn() }));

vi.mock("../main/run/states.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../main/run/states.ts")>();
  return {
    ...actual,
    leaveState: (...args: Parameters<typeof actual.leaveState>) => {
      stateWrites.leaveState(...args);
      actual.leaveState(...args);
    },
  };
});

const restore: Array<() => void> = [];

afterEach(() => {
  while (restore.length > 0) restore.pop()?.();
});

function fakeEngine() {
  let receive: ((event: { data: unknown }) => void) | undefined;
  let exited: ((code: number) => void) | undefined;
  const sent: unknown[] = [];
  const port: MessagePortLike = {
    // `makeEngineHost` sends every command down port1, so this is where the
    // start command — and the config the runtime built — actually goes.
    postMessage: (message) => { sent.push(message); },
    on: (_event, listener) => { receive = listener; },
    start: () => {},
    close: () => {},
  };
  const other: MessagePortLike = { postMessage: () => {}, on: () => {} };

  restore.push(configureEngineHost({
    enginePath: "fake-engine",
    fork: () => ({
      postMessage: () => {},
      kill: () => { exited?.(0); return true; },
      on: (_event, listener) => { exited = listener; },
      off: () => {},
    }),
    makeChannel: () => ({ port1: port, port2: other }),
  }));

  return {
    sent,
    emit(message: EngineMessage): void {
      if (receive === undefined) throw new Error("engine is not connected");
      receive({ data: message });
    },
    crash(): void {
      exited?.(1);
    },
  };
}

async function running() {
  const dir = await mkdtemp(join(tmpdir(), "babelbook-run-state-"));
  const db = openDatabase(":memory:");
  migrate(db, loadMigrations("app/main/db/migrations"));
  db.prepare(`
    INSERT INTO provider (id, name, route, headers, options)
    VALUES ('pv1', 'Acme', 'openai-compatible', '{}', '{}')
  `).run();
  db.prepare(`
    INSERT INTO provider_model (id, provider_id, model_id, display_name)
    VALUES ('pm1', 'pv1', 'm1', 'M1')
  `).run();
  const epubPath = join(dir, "book.epub");
  await writeFile(epubPath, await buildEpub({
    title: "The Book", language: "en",
    documents: [{ path: "OEBPS/c1.xhtml", xhtml: "<p>One</p>" }],
  }));
  const created = await createProject(db, dir, {
    epubPath, targetLanguage: "it", providerId: "pv1", modelId: "m1",
  });
  const engine = fakeEngine();
  const runtime = makeRunRuntime({
    db,
    // The two gates used to be read from here. This object is now the whole of
    // what the runtime is allowed to ask the application.
    settings: () => ({ concurrency: 2 }),
    backendSpec: () => ({ kind: "fake" }),
    broadcast: () => {},
  });
  await runtime.start(created.id);
  return { db, id: created.id, engine, runtime };
}

/**
 * Two projects ready to run, and the ear the runtime gives the engine.
 *
 * The ids are fixed because the tests below are about ownership: the project
 * a run belongs to and the one made to wait are easier to tell apart as p1
 * and p2 than as two generated ids. Each is given the open `translate` phase
 * a live run announces, so that whatever ends the run lands on a phase that
 * exists — the history a pause or a failure is written into. The workspaces
 * are paths that exist nowhere: a run in these tests owns no files, and the
 * diagnostics pruning is best-effort by design.
 */
function harness() {
  const db = openDatabase(":memory:");
  migrate(db, loadMigrations("app/main/db/migrations"));
  db.prepare(`
    INSERT INTO provider (id, name, route, headers, options)
    VALUES ('pv1', 'Acme', 'openai-compatible', '{}', '{}')
  `).run();
  db.prepare(`
    INSERT INTO provider_model (id, provider_id, model_id, display_name)
    VALUES ('pm1', 'pv1', 'm1', 'M1')
  `).run();
  for (const id of ["p1", "p2"] as const) {
    db.prepare(`
      INSERT INTO project (id, filename, title, workspace_path, source_sha256, created_at,
                           source_language, target_language, state, layout)
      VALUES (?, ?, ?, ?, ?, ?, 'en', 'it', 'ready', 'reflowable')
    `).run(id, `${id}.epub`, id === "p1" ? "One" : "Two", `/${id}`, `sha-${id}`,
      "2026-09-01T09:00:00.000Z");
    enterState(db, { projectId: id, kind: "phase", name: "translate" });
  }
  const engine = fakeEngine();
  const runtime = makeRunRuntime({
    db,
    settings: () => ({ concurrency: 2 }),
    backendSpec: () => ({ kind: "fake" }),
    broadcast: () => {},
  });
  return {
    db,
    runtime,
    /** Speaks to the runtime as the engine would: through the listener `on` registered. */
    feed: (message: EngineMessage): void => { engine.emit(message); },
  };
}

/** The project's state as the library reads it: the machine's verdict, kept on the row. */
function stateOf(db: DatabaseSync, projectId: string): string {
  const row = db.prepare("SELECT state FROM project WHERE id = ?").get(projectId) as
    { state: string } | undefined;
  if (row === undefined) throw new Error(`no such project: ${projectId}`);
  return row.state;
}

/** The last phase of the history: the row a pause or a failure is written into. */
function lastPhase(db: DatabaseSync, projectId: string): StateRecord {
  const last = statesOf(db, projectId).filter((state) => state.kind === "phase").at(-1);
  if (last === undefined) throw new Error(`no phase in the history of ${projectId}`);
  return last;
}

describe("the runtime's state history", () => {
  it("keeps the run until asynchronous composition has actually ended", async () => {
    const { db, id, engine, runtime } = await running();

    engine.emit({ type: "transition", event: "TRANSLATED" });
    engine.emit({ type: "phase", phase: "compose" });
    engine.emit({
      type: "done",
      summary: {
        units: { total: 1, translated: 1, fellBack: 0, identical: 0 },
        notTranslated: {}, tokensIn: 12, tokensOut: 8, reasoningTokens: 0,
      },
    });

    expect(runtime.active).toBe(id);
    expect(statesOf(db, id).find((state) => state.kind === "phase" && state.name === "compose"))
      .toMatchObject({ outcome: null, leftAt: null });

    composition.resolve({ status: "complete" });
    await vi.waitFor(() => expect(runtime.active).toBeNull());
    expect(statesOf(db, id).find((state) => state.kind === "phase" && state.name === "compose"))
      .toMatchObject({ outcome: "done", leftAt: expect.any(String) });
  });

  it("fails the phase and releases the run when composition rejects", async () => {
    const { db, id, engine, runtime } = await running();

    engine.emit({ type: "transition", event: "TRANSLATED" });
    engine.emit({ type: "phase", phase: "compose" });
    engine.emit({
      type: "done",
      summary: {
        units: { total: 1, translated: 1, fellBack: 0, identical: 0 },
        notTranslated: {}, tokensIn: 12, tokensOut: 8, reasoningTokens: 0,
      },
    });
    composition.reject(new BabelError("the file is not where it was", {
      code: "SOURCE_MISSING", fault: "input",
    }));

    await vi.waitFor(() => expect(runtime.active).toBeNull());
    expect(statesOf(db, id).find((state) => state.kind === "phase" && state.name === "compose"))
      .toMatchObject({ outcome: "failed", info: { code: "SOURCE_MISSING", fault: "input" } });
    expect(statesOf(db, id).filter((state) => state.kind === "project").at(-1))
      .toMatchObject({ name: "failed" });
  });

  /**
   * A composition that cannot write its book is not a rejected book: the
   * machine would not let us, and once somebody clears the way the same
   * translations still compose. The fault decides the ending, exactly as it
   * does for the engine's own failures.
   */
  it("pauses the phase when composition cannot write, and somebody has to act", async () => {
    const { db, id, engine, runtime } = await running();

    engine.emit({ type: "transition", event: "TRANSLATED" });
    engine.emit({ type: "phase", phase: "compose" });
    engine.emit({
      type: "done",
      summary: {
        units: { total: 1, translated: 1, fellBack: 0, identical: 0 },
        notTranslated: {}, tokensIn: 12, tokensOut: 8, reasoningTokens: 0,
      },
    });
    composition.reject(new BabelError("the machine would not let us write", {
      code: "PATH_NOT_WRITABLE", fault: "config", detail: { path: "/w/out", errno: "EACCES" },
    }));

    await vi.waitFor(() => expect(runtime.active).toBeNull());
    expect(statesOf(db, id).find((state) => state.kind === "phase" && state.name === "compose"))
      .toMatchObject({ outcome: "paused", info: { code: "PATH_NOT_WRITABLE", fault: "config" } });
    expect(statesOf(db, id).filter((state) => state.kind === "project").at(-1))
      .toMatchObject({ name: "paused" });
  });

  it("does not let a stale composition overwrite a crash pause", async () => {
    const { db, id, engine, runtime } = await running();

    engine.emit({ type: "transition", event: "TRANSLATED" });
    engine.emit({ type: "phase", phase: "compose" });
    engine.crash();
    await vi.waitFor(() => expect(runtime.active).toBeNull());
    expect(statesOf(db, id).filter((state) => state.kind === "project").at(-1))
      .toMatchObject({ name: "paused" });

    composition.resolve({ status: "complete" });
    await Promise.resolve();
    await Promise.resolve();
    expect(statesOf(db, id).filter((state) => state.kind === "project").at(-1))
      .toMatchObject({ name: "paused" });
    expect(statesOf(db, id).find((state) => state.kind === "phase" && state.name === "compose"))
      .toMatchObject({ outcome: "paused" });
  });

  it("does not apply an old composition to a restarted run of the same project", async () => {
    const { db, id, engine, runtime } = await running();

    engine.emit({ type: "transition", event: "TRANSLATED" });
    engine.emit({ type: "phase", phase: "compose" });
    engine.crash();
    await vi.waitFor(() => expect(runtime.active).toBeNull());

    await runtime.start(id);
    engine.emit({ type: "transition", event: "TRANSLATED" });
    expect(runtime.active).toBe(id);
    expect(statesOf(db, id).filter((state) => state.kind === "project").at(-1))
      .toMatchObject({ name: "composing" });

    // This resolves the abandoned first run; the restarted run has not begun
    // its own compose phase yet and must keep ownership.
    composition.resolve({ status: "complete" });
    await Promise.resolve();
    await Promise.resolve();

    expect(runtime.active).toBe(id);
    expect(statesOf(db, id).filter((state) => state.kind === "project").at(-1))
      .toMatchObject({ name: "composing" });
    expect(statesOf(db, id).find((state) => state.kind === "phase" && state.name === "compose"))
      .toMatchObject({ outcome: "paused" });
  });

  it("does not abandon the active composition when another project is paused", async () => {
    const { db, id, engine, runtime } = await running();
    db.prepare(`
      INSERT INTO project (id, filename, title, workspace_path, source_sha256, created_at,
                           source_language, target_language, state, layout)
      VALUES ('p2', 'other.epub', 'Other', '/w2', 'sha2', '2026-08-30T09:00:00.000Z',
              'en', 'it', 'ready', 'reflowable')
    `).run();

    engine.emit({ type: "transition", event: "TRANSLATED" });
    engine.emit({ type: "phase", phase: "compose" });
    engine.emit({
      type: "done",
      summary: {
        units: { total: 1, translated: 1, fellBack: 0, identical: 0 },
        notTranslated: {}, tokensIn: 12, tokensOut: 8, reasoningTokens: 0,
      },
    });

    await runtime.pause("p2");
    expect(runtime.active).toBe(id);

    composition.resolve({ status: "complete" });
    await vi.waitFor(() => expect(runtime.active).toBeNull());
    expect(statesOf(db, id).filter((state) => state.kind === "project").at(-1)?.name)
      .toMatch(/^(done|incomplete)$/);
  });

  it("finishes one phase when the engine enters the next", async () => {
    const { db, id, engine } = await running();

    engine.emit({ type: "phase", phase: "candidates" });
    engine.emit({ type: "phase", phase: "code-index" });

    expect(statesOf(db, id).find((state) => state.kind === "phase" && state.name === "candidates"))
      .toMatchObject({ outcome: "done", leftAt: expect.any(String) });
    expect(statesOf(db, id).find((state) => state.kind === "phase" && state.name === "code-index"))
      .toMatchObject({ outcome: null, leftAt: null });
  });

  it("records the run starting and closes a phase when the engine is done", async () => {
    const { db, id, engine } = await running();

    engine.emit({ type: "phase", phase: "translate" });
    engine.emit({
      type: "done",
      summary: {
        units: { total: 3, translated: 2, fellBack: 1, identical: 0 },
        notTranslated: {}, tokensIn: 40, tokensOut: 20, reasoningTokens: 0,
      },
    });

    expect(statesOf(db, id).filter((state) => state.kind === "project").map((state) => state.name))
      .toEqual(["ready", "running"]);
    expect(statesOf(db, id).find((state) => state.kind === "phase" && state.name === "translate"))
      .toMatchObject({ outcome: "done", info: { units: { total: 3, translated: 2 } } });
  });

  it("records why a phase failed", async () => {
    const { db, id, engine } = await running();

    engine.emit({ type: "phase", phase: "translate" });
    engine.emit({ type: "failed", code: "provider-529", fault: "defect" });

    expect(statesOf(db, id).find((state) => state.kind === "phase" && state.name === "translate"))
      .toMatchObject({ outcome: "failed", info: { code: "provider-529" } });
    expect(statesOf(db, id).filter((state) => state.kind === "project").at(-1))
      .toMatchObject({ name: "failed" });
  });

  /**
   * The half a run got through is the reason to offer it again.
   *
   * A translation that died on a provider error left its units in the store,
   * under the key the next run will look them up by. Refusing to start meant
   * the only thing on offer was composing a book that was mostly the original
   * — and paying for the whole translation again was not on offer at all.
   */
  it("picks a failed run back up, and keeps what it had already translated", async () => {
    const { db, id, engine, runtime } = await running();

    engine.emit({ type: "phase", phase: "translate" });
    engine.emit({ type: "failed", code: "provider-529", fault: "defect" });
    expect((db.prepare("SELECT state FROM project WHERE id = ?").get(id) as { state: string }).state)
      .toBe("failed");

    await runtime.start(id);

    expect((db.prepare("SELECT state FROM project WHERE id = ?").get(id) as { state: string }).state)
      .toBe("running");
    // The key is not rewritten into something else on the way back in: the
    // stored translations are found under it, or resuming pays twice.
    expect(statesOf(db, id).filter((state) => state.kind === "project").map((state) => state.name))
      .toEqual(["ready", "running", "failed", "running"]);
  });

  /**
   * Read at every start, because the settings dialog lets the reader write it
   * between two of them — and it does not rename the work: a line added about
   * the narrator is no reason to pay for half a book a second time.
   */
  it("hands the engine what the reader wrote about the book, under the same key", async () => {
    const { db, id, engine, runtime } = await running();
    const configs = () => engine.sent
      .filter((command) => (command as { type: string }).type === "start")
      .map((command) => (command as { config: RunConfig }).config);
    expect(configs()[0]).not.toHaveProperty("description");

    await runtime.pause(id);
    db.prepare("UPDATE project SET description = ' A satire told by a tired notary. ' WHERE id = ?").run(id);
    await runtime.start(id);

    expect(configs()[1]).toMatchObject({
      description: "A satire told by a tired notary.", cacheKey: configs()[0]!.cacheKey,
    });
  });

  /** Guides what is still to be done, like the description, and like it renames nothing. */
  it("hands the engine the style the book has, under the same key", async () => {
    const { db, id, engine, runtime } = await running();
    const configs = () => engine.sent
      .filter((command) => (command as { type: string }).type === "start")
      .map((command) => (command as { config: RunConfig }).config);
    expect(configs()[0]).not.toHaveProperty("style");

    await runtime.pause(id);
    db.prepare("UPDATE project SET style = ? WHERE id = ?").run('{"reader":"voi"}', id);
    await runtime.start(id);

    expect(configs()[1]).toMatchObject({ style: { reader: "voi" }, cacheKey: configs()[0]!.cacheKey });
  });

  it("closes the active phase when a run is paused", async () => {
    const { db, id, engine, runtime } = await running();

    engine.emit({ type: "phase", phase: "translate" });
    await runtime.pause(id);

    expect(statesOf(db, id).find((state) => state.kind === "phase" && state.name === "translate"))
      .toMatchObject({ outcome: "paused" });
    expect(statesOf(db, id).filter((state) => state.kind === "project").at(-1))
      .toMatchObject({ name: "paused" });
  });

  it("closes the active phase when the engine exits unexpectedly", async () => {
    const { db, id, engine, runtime } = await running();

    engine.emit({ type: "phase", phase: "translate" });
    engine.crash();

    await vi.waitFor(() => expect(runtime.active).toBeNull());
    expect(statesOf(db, id).find((state) => state.kind === "phase" && state.name === "translate"))
      .toMatchObject({ outcome: "paused", leftAt: expect.any(String) });
    expect(statesOf(db, id).filter((state) => state.kind === "project").at(-1))
      .toMatchObject({ name: "paused" });
  });
});

describe("a run that stops", () => {
  /**
   * The cut the taxonomy exists for. Credit that ran out is not a rejected
   * book: resuming tomorrow finishes it, and the badge must not say
   * "Rifiutato" of a book nobody rejected.
   */
  it("pauses when resuming would fix it", async () => {
    const { runtime, db, feed } = harness();
    await runtime.start("p1");

    feed({ type: "failed", code: "PROVIDER_OUT_OF_CREDIT", fault: "exhausted" });

    expect(stateOf(db, "p1")).toBe("paused");
    const phase = lastPhase(db, "p1");
    expect(phase.outcome).toBe("paused");
    expect(phase.info).toMatchObject({ code: "PROVIDER_OUT_OF_CREDIT", fault: "exhausted" });
  });

  it("fails when resuming would not", async () => {
    const { runtime, db, feed } = harness();
    await runtime.start("p1");

    feed({ type: "failed", code: "GATE_REFUSED", fault: "refused" });

    expect(stateOf(db, "p1")).toBe("failed");
    expect(lastPhase(db, "p1").info).toMatchObject({ fault: "refused" });
  });

  /** Three variables that mean "who owns the engine" must go blank together. */
  it("lets go of the engine on every ending", async () => {
    const { runtime, feed } = harness();
    await runtime.start("p1");
    feed({ type: "failed", code: "PROVIDER_UNREACHABLE", fault: "transient" });

    expect(runtime.active).toBeNull();
    await expect(runtime.start("p2")).resolves.toBeUndefined();
  });

  /**
   * A project already paused refuses another PAUSE, and writing the state
   * anyway records something the machine never lived through. The write is
   * watched, not its effect on the rows: `leaveState` only touches rows still
   * open, so a refused write that lands on nothing leaves the history looking
   * exactly like no write at all — the rows cannot tell those apart, the spy
   * can.
   */
  it("does not write a pause the machine refused", async () => {
    const { runtime, db } = harness();
    await runtime.start("p1");

    await runtime.pause("p1");
    expect(stateWrites.leaveState)
      .toHaveBeenCalledWith(db, { projectId: "p1", kind: "phase", outcome: "paused" });

    stateWrites.leaveState.mockClear();
    await runtime.pause("p1");
    expect(stateWrites.leaveState).not.toHaveBeenCalled();
  });

  it("refuses with a class the screen can act on", async () => {
    const { runtime } = harness();
    await runtime.start("p1");
    await expect(runtime.start("p2")).rejects.toMatchObject({
      code: "ENGINE_BUSY", fault: "config",
    });
  });
});

/**
 * Production break: the machine was moved to `running` first and the backend
 * was built after. A key that could not be read threw in between, and the book
 * stayed "in corso" with no engine behind it, for as long as anyone watched.
 */
describe("a run that cannot be started", () => {
  function refusing(state: "ready" | "waiting-terms") {
    const db = openDatabase(":memory:");
    migrate(db, loadMigrations("app/main/db/migrations"));
    db.prepare(`
      INSERT INTO project (id, filename, title, workspace_path, source_sha256, created_at,
                           source_language, target_language, state, layout)
      VALUES ('p1', 'p1.epub', 'One', '/p1', 'sha-p1', '2026-09-01T09:00:00.000Z',
              'en', 'it', ?, 'reflowable')
    `).run(state);
    const engine = fakeEngine();
    let readable = false;
    const runtime = makeRunRuntime({
      db,
      settings: () => ({ concurrency: 2 }),
      backendSpec: () => {
        if (!readable) throw new BabelError("unreadable", { code: "KEY_UNREADABLE", fault: "config" });
        return { kind: "fake" };
      },
      broadcast: () => {},
    });
    const runs = (): number =>
      (db.prepare("SELECT count(*) AS n FROM run").get() as { n: number }).n;
    return { db, engine, runtime, runs, repair: (): void => { readable = true; } };
  }

  it("leaves the book where it was, says why, and starts once the cause is gone", async () => {
    const { db, engine, runtime, runs, repair } = refusing("ready");

    await expect(runtime.start("p1")).rejects.toMatchObject({ code: "KEY_UNREADABLE" });
    expect(stateOf(db, "p1")).toBe("ready");
    expect(runtime.active).toBeNull();
    expect(runs()).toBe(0);
    expect(engine.sent.some((sent) => (sent as { type?: string }).type === "start")).toBe(false);

    repair();
    await runtime.start("p1");
    expect(stateOf(db, "p1")).toBe("running");
    expect(runs()).toBe(1);
  });

  it("does not close a gate it could not walk through", async () => {
    const { db, runtime, runs, repair } = refusing("waiting-terms");

    await expect(runtime.approve("p1", "terms")).rejects.toMatchObject({ code: "KEY_UNREADABLE" });
    expect(stateOf(db, "p1")).toBe("waiting-terms");
    expect(runs()).toBe(0);

    repair();
    await runtime.approve("p1", "terms");
    expect(stateOf(db, "p1")).toBe("running");
  });
});

describe("where the runtime reads the two gates", () => {
  it("takes them off the project's row, and not off the settings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "babelbook-run-gates-"));
    const db = openDatabase(":memory:");
    migrate(db, loadMigrations("app/main/db/migrations"));
    db.prepare(`
      INSERT INTO provider (id, name, route, headers, options)
      VALUES ('pv1', 'Acme', 'openai-compatible', '{}', '{}')
    `).run();
    db.prepare(`
      INSERT INTO provider_model (id, provider_id, model_id, display_name)
      VALUES ('pm1', 'pv1', 'm1', 'M1')
    `).run();

    const epubPath = join(dir, "book.epub");
    await writeFile(epubPath, await buildEpub({
      title: "The Book", language: "en",
      documents: [{ path: "OEBPS/c1.xhtml", xhtml: "<p>One</p>" }],
    }));
    const created = await createProject(db, dir, {
      epubPath, targetLanguage: "it", providerId: "pv1", modelId: "m1",
    });

    // One closed, one open: two booleans read from one place would both be
    // right by accident if the place were the wrong one.
    db.prepare(`
      UPDATE project SET auto_accept_terms = 0, auto_accept_exclusions = 1 WHERE id = ?
    `).run(created.id);

    const engine = fakeEngine();
    const runtime = makeRunRuntime({
      db,
      settings: () => ({ concurrency: 2 }),
      backendSpec: () => ({ kind: "fake" }),
      broadcast: () => {},
    });
    await runtime.start(created.id);

    const start = engine.sent.find((message) =>
      (message as { type?: string }).type === "start") as { config: RunConfig };
    expect(start.config).toMatchObject({ autoAcceptTerms: false, autoAcceptExclusions: true });
  });
});

/**
 * A capability the catalogue claimed and the endpoint denied.
 *
 * The engine is where the refusal is felt and the database is where the claim
 * lives, so the fact has to cross the seam between them. If it does not, every
 * run of that book pays the same refused call to learn the same thing.
 */
describe("a capability the endpoint refused", () => {
  it("is written beside the claim, not over it, so the next run never asks again", async () => {
    const { db, engine } = await running();
    db.prepare("UPDATE provider_model SET capabilities = ? WHERE id = 'pm1'")
      .run(JSON.stringify({ toolCall: true, reasoning: true, structuredOutput: true, attachment: false }));

    engine.emit({ type: "capability", name: "structuredOutput", supported: false });

    const row = db.prepare("SELECT capabilities, refused FROM provider_model WHERE id = 'pm1'")
      .get() as { capabilities: string; refused: string | null };
    expect(JSON.parse(row.refused ?? "{}")["structuredOutput"]).toBe(true);
    // The catalogue's own column is left exactly as the catalogue wrote it: a
    // refusal is a fact about the endpoint, and the claim it contradicts is
    // what the cache key is built from.
    const claimed = JSON.parse(row.capabilities) as Record<string, boolean>;
    expect(claimed["structuredOutput"]).toBe(true);
    expect(claimed["toolCall"]).toBe(true);
  });

  it("writes the refusal even for a model the catalogue said nothing about", async () => {
    const { db, engine } = await running();

    engine.emit({ type: "capability", name: "structuredOutput", supported: false });

    const row = db.prepare("SELECT refused FROM provider_model WHERE id = 'pm1'")
      .get() as { refused: string | null };
    expect(JSON.parse(row.refused ?? "{}")["structuredOutput"]).toBe(true);
  });

  /**
   * The regression this whole column exists to prevent.
   *
   * The key names the work, so it is built from what the catalogue claims. The
   * backend sends what the endpoint will actually take, which after a refusal
   * is the other contract — and reading the key from that answer is what once
   * renamed a book's work halfway through and translated all of it again.
   */
  it("leaves the cache key on the catalogue's claim, not on what was sent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "babelbook-refused-key-"));
    const db = openDatabase(":memory:");
    migrate(db, loadMigrations("app/main/db/migrations"));
    db.prepare(`
      INSERT INTO provider (id, name, route, headers, options)
      VALUES ('pv1', 'Acme', 'openai-compatible', '{}', '{}')
    `).run();
    db.prepare(`
      INSERT INTO provider_model (id, provider_id, model_id, display_name, capabilities, refused)
      VALUES ('pm1', 'pv1', 'm1', 'M1', ?, ?)
    `).run(JSON.stringify({ structuredOutput: true }), JSON.stringify({ structuredOutput: true }));
    const epubPath = join(dir, "book.epub");
    await writeFile(epubPath, await buildEpub({
      title: "The Book", language: "en",
      documents: [{ path: "OEBPS/c1.xhtml", xhtml: "<p>One</p>" }],
    }));
    const created = await createProject(db, dir, {
      epubPath, targetLanguage: "it", providerId: "pv1", modelId: "m1",
    });
    fakeEngine();
    const runtime = makeRunRuntime({
      db,
      settings: () => ({ concurrency: 2 }),
      // What the endpoint will take: the shape has already been refused once.
      backendSpec: () => ({
        kind: "sdk", spec: "openai-compatible:m1", apiKey: null, baseUrl: null,
        headers: {}, options: {}, name: null, structured: false,
      }),
      broadcast: () => {},
    });

    await runtime.start(created.id);

    const row = db.prepare("SELECT cache_key FROM project WHERE id = ?")
      .get(created.id) as { cache_key: string };
    expect(row.cache_key)
      .toBe(projectCacheKey(db, created.id, "openai-compatible:m1", "off", "schema", true));
  });
});

describe("where the run reads its reasoning", () => {
  /**
   * The key names the work, and the reasoning is part of what the work is. It
   * used to be read from the model's row, which meant two books on one model
   * could not disagree; now it comes from the book.
   */
  it("keys the run by the reasoning the project chose, not the model's", async () => {
    const { db, id, runtime } = await running();
    db.prepare("UPDATE provider_model SET capabilities = ?")
      .run(JSON.stringify({ toolCall: true, reasoning: true, structuredOutput: false, attachment: false }));

    db.prepare("UPDATE project SET reasoning_level = 'off' WHERE id = ?").run(id);
    await runtime.pause(id);
    await runtime.start(id);
    const off = (db.prepare("SELECT cache_key AS key FROM project WHERE id = ?")
      .get(id) as { key: string }).key;

    db.prepare("UPDATE project SET reasoning_level = 'max' WHERE id = ?").run(id);
    await runtime.pause(id);
    await runtime.start(id);
    const max = (db.prepare("SELECT cache_key AS key FROM project WHERE id = ?")
      .get(id) as { key: string }).key;

    expect(max).not.toBe(off);
  });
});
