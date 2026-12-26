import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readEpub } from "../../core/epub/index.ts";
import type { LlmBackend } from "../../core/ports.ts";
import { buildEpub } from "../../core/test/corpus/build.ts";
import { fakeBackend } from "../engine/fake.ts";
import { loadMigrations, migrate, openDatabase } from "../main/db/open.ts";
import { SqliteProjectStore } from "../main/db/store.ts";
import { createProject } from "../main/projects/create.ts";
import { configureEngineHost } from "../main/run/engine-host.ts";
import { makeMachineHost } from "../main/run/machine-host.ts";
import { makeEngineRunner } from "../main/run/orchestrator.ts";
import { makeRunRuntime } from "../main/run/runtime.ts";
import { buildHandlers, type IpcDeps } from "../main/ipc.ts";
import { decideTerms } from "../main/terms/approve.ts";
import type { EngineCommand, EngineMessage, MessagePortLike } from "../shared/run.ts";

/**
 * The key an older version of the application translated the book under.
 *
 * Not the one a run would compute today, and that is the ordinary case: the
 * prompt's version is in the key, so every release that rewords the prompt
 * renames the work of every book finished before it.
 */
const KEY = "key-of-an-older-prompt";

const restore: Array<() => void> = [];
afterEach(() => { while (restore.length > 0) restore.pop()?.(); });

/**
 * The engine, in this process and otherwise real.
 *
 * The runtime forks it and speaks to it down a port; here the port is a pair
 * of functions and what answers is the production runner over the production
 * store, so what these tests read in the EPUB was put there by the same path
 * that puts it there for a reader.
 */
function engineInProcess(db: DatabaseSync, backend: LlmBackend) {
  let receive: ((event: { data: unknown }) => void) | undefined;
  let abort = new AbortController();
  const started: Array<Extract<EngineCommand, { type: "start" }>> = [];
  const asked: string[] = [];
  /** When true the engine takes the order and never works: a run held in flight. */
  let held = false;

  const emit = (message: EngineMessage): void => receive?.({ data: message });
  const counting: LlmBackend = {
    call: async (input) => {
      asked.push(...[...input.prompt.matchAll(/^\[u:([^\]]+)\]/gm)].map((found) => found[1]!));
      return backend.call(input);
    },
  };

  const port1: MessagePortLike = {
    postMessage: (message) => {
      const command = message as EngineCommand;
      if (command.type === "pause") abort.abort();
      if (command.type !== "start") return;
      started.push(command);
      if (held) return;
      abort = new AbortController();
      void makeEngineRunner({ backend: counting })({
        projectId: command.projectId,
        runId: command.runId,
        workspaceRoot: command.workspaceRoot,
        config: command.config,
        backendSpec: command.backend,
        machineSnapshot: command.machineSnapshot,
        store: new SqliteProjectStore(db, command.projectId, command.runId),
        emit,
        signal: abort.signal,
      });
    },
    on: (_event, listener) => { receive = listener; },
    start: () => {},
    close: () => {},
  };
  restore.push(configureEngineHost({
    enginePath: "engine-in-process",
    fork: () => ({ postMessage: () => {}, kill: () => true, on: () => {}, off: () => {} }),
    makeChannel: () => ({ port1, port2: { postMessage: () => {}, on: () => {} } }),
  }));
  return { started, asked, hold: (on: boolean) => { held = on; } };
}

/** Obeys the terminology it is given, which is all these tests need of a model. */
const obedient = (): LlmBackend => {
  const inner = fakeBackend();
  return {
    call: async (input) => {
      const answer = await inner.call(input);
      const told = `${input.system ?? ""}\n${input.prompt}`.includes("torrente");
      return { ...answer, text: told ? answer.text.replaceAll("creek", "torrente") : answer.text };
    },
  };
};

/** A book translated, composed and closed under a key nobody would compute today. */
async function finished() {
  const dir = await mkdtemp(join(tmpdir(), "babelbook-revise-"));
  const db = openDatabase(":memory:");
  migrate(db, loadMigrations("app/main/db/migrations"));
  db.exec(`
    INSERT INTO provider (id, name, route, headers, options)
    VALUES ('pv1', 'Acme', 'openai-compatible', '{}', '{}');
    INSERT INTO provider_model (id, provider_id, model_id, display_name)
    VALUES ('pm1', 'pv1', 'm1', 'M1');
  `);

  const book = async (name: string): Promise<string> => {
    const epubPath = join(dir, `${name}.epub`);
    await writeFile(epubPath, await buildEpub({
      title: name, language: "en",
      documents: [{
        path: "OEBPS/c1.xhtml",
        xhtml: "<p>They reached the creek.</p><p>The hills were quiet.</p><p>A creek again.</p>",
      }],
    }));
    const { id } = await createProject(db, dir, {
      epubPath, targetLanguage: "it", providerId: "pv1", modelId: "m1",
    });
    return id;
  };

  const id = await book("One");
  db.prepare("UPDATE project SET cache_key = ? WHERE id = ?").run(KEY, id);
  db.prepare(`
    INSERT INTO term (id, project_id, source, target, rule, origin, approval_state)
    VALUES ('t1', ?, 'creek', 'ruscello', 'must', 'extracted', 'approved')
  `).run(id);

  const store = new SqliteProjectStore(db, id);
  const units = await store.units();
  for (const unit of units) {
    await store.putTranslation({
      unitId: unit.id, text: `PRIMA ${unit.source}`, cacheKey: KEY,
      attempts: 1, outcome: "translated",
    });
  }

  const engine = engineInProcess(db, obedient());
  const runtime = makeRunRuntime({
    db,
    settings: () => ({ concurrency: 1 }),
    backendSpec: () => ({ kind: "fake" }),
    broadcast: () => {},
  });

  const host = makeMachineHost(db, id, {
    hasLanguage: true, autoAcceptTerms: true, autoAcceptExclusions: true,
  });
  for (const type of ["START", "TERMS_READY", "CODE_INDEXED", "TRANSLATED"] as const) {
    host.send({ type });
  }
  await runtime.start(id);
  expect(stateOf(db, id)).toBe("done");

  const creeks = [units[0]!.id, units[2]!.id];
  const decide = vi.fn(() => decideTerms(db, id, [
    { id: "t1", approval: "approved", target: "torrente" },
  ]));
  return { db, id, runtime, engine, units, creeks, decide, book };
}

const stateOf = (db: DatabaseSync, id: string): string =>
  (db.prepare("SELECT state FROM project WHERE id = ?").get(id) as { state: string }).state;

const renderingOf = (db: DatabaseSync): string =>
  (db.prepare("SELECT target FROM term WHERE id = 't1'").get() as { target: string }).target;

const held = (db: DatabaseSync, id: string): number =>
  (db.prepare(`
    SELECT count(*) AS n FROM translation t JOIN unit u ON u.id = t.unit_id
     WHERE u.project_id = ? AND t.cache_key = ?
  `).get(id, KEY) as { n: number }).n;

async function chapter(db: DatabaseSync, id: string): Promise<string> {
  const { json } = db.prepare(
    "SELECT result_json AS json FROM project_phase_result WHERE project_id = ? AND phase = 'compose'",
  ).get(id) as { json: string };
  const { outputPath } = JSON.parse(json) as { outputPath: string };
  return (await readEpub(await readFile(outputPath))).get("OEBPS/c1.xhtml")!.toString("utf8");
}

/**
 * Production break: changing a term in a finished book deleted the translations
 * carrying it and stopped there. Nothing translated them again — an ending
 * accepted only a recomposition — so the next download wrote those paragraphs
 * back in the original language, over the good file, and the book still said
 * it was complete.
 */
describe("a term changed in a finished book", () => {
  it("is in the book when the revision ends, and nothing is left in the original", async () => {
    const { db, id, runtime, creeks, decide } = await finished();

    await runtime.revise(id, creeks, decide);
    await vi.waitFor(() => expect(stateOf(db, id)).toBe("done"));

    const text = await chapter(db, id);
    expect(text).toContain("They reached the torrente.");
    expect(text).toContain("A torrente again.");
    expect(text).toContain("PRIMA The hills were quiet.");
    expect(runtime.active).toBeNull();
  });

  /**
   * The screen quotes a number of units and the reader accepts that number.
   * Keyed the way a new run is, the book would find none of its own work and
   * translate itself from the first page, at the price of a whole book.
   */
  it("asks the model for the units it announced and for no other", async () => {
    const { db, id, runtime, engine, creeks, decide } = await finished();

    await runtime.revise(id, creeks, decide);
    await vi.waitFor(() => expect(stateOf(db, id)).toBe("done"));

    expect(engine.asked).toEqual(creeks);
    expect(engine.started[0]!.config.cacheKey).toBe(KEY);
  });

  it("keeps to those units when it is paused and picked up again", async () => {
    const { db, id, runtime, engine, creeks, decide } = await finished();
    engine.hold(true);
    await runtime.revise(id, creeks, decide);
    await runtime.pause(id);
    expect(stateOf(db, id)).toBe("paused");

    engine.hold(false);
    await runtime.start(id);
    await vi.waitFor(() => expect(stateOf(db, id)).toBe("done"));

    expect(engine.asked).toEqual(creeks);
    expect(await chapter(db, id)).toContain("A torrente again.");
  });

  /** Refused whole: a term saved without its retranslation is the bug again, smaller. */
  it("changes nothing at all while another book holds the engine", async () => {
    const { db, id, runtime, engine, units, creeks, decide, book } = await finished();
    const other = await book("Two");
    engine.hold(true);
    await runtime.start(other);

    await expect(runtime.revise(id, creeks, decide)).rejects.toMatchObject({ code: "ENGINE_BUSY" });

    expect(decide).not.toHaveBeenCalled();
    expect(renderingOf(db)).toBe("ruscello");
    expect(held(db, id)).toBe(units.length);
    expect(stateOf(db, id)).toBe("done");
  });

  it("changes nothing when the file on disk is no longer the one it was cut from", async () => {
    const { db, id, runtime, units, creeks, decide } = await finished();
    db.prepare("UPDATE project SET source_sha256 = 'another' WHERE id = ?").run(id);

    await expect(runtime.revise(id, creeks, decide)).rejects.toMatchObject({ code: "SOURCE_CHANGED" });

    expect(decide).not.toHaveBeenCalled();
    expect(held(db, id)).toBe(units.length);
  });

  /**
   * The units already translated in this run would lose their row with nobody
   * left to ask for them again: the chunks were planned when it started.
   */
  it("is refused while that very book is being translated", async () => {
    const { db, id, runtime, engine, creeks, decide } = await finished();
    engine.hold(true);
    await runtime.revise(id, creeks, decide);
    const before = held(db, id);

    await expect(runtime.revise(id, creeks, decide)).rejects.toMatchObject({ code: "ALREADY_RUNNING" });

    expect(decide).toHaveBeenCalledTimes(1);
    expect(held(db, id)).toBe(before);
  });

  /** A stopped book has its own way back, and starting it is still its reader's to press. */
  it("does not set a paused book going: the resume that is on offer picks the units up", async () => {
    const { db, id, runtime, engine, creeks, decide } = await finished();
    engine.hold(true);
    await runtime.revise(id, creeks, decide);
    await runtime.pause(id);
    const orders = engine.started.length;

    await runtime.revise(id, creeks, decide);

    expect(decide).toHaveBeenCalledTimes(2);
    expect(stateOf(db, id)).toBe("paused");
    expect(engine.started).toHaveLength(orders);
  });

  /**
   * The settings dialog says the units already translated will stop counting,
   * and somebody pressed yes. Holding on to the old key would make that false,
   * and would finish an Italian book in French when the language is what moved.
   */
  it("stops being a revision when the book's own contract changes under it", async () => {
    const { db, id, runtime, engine, creeks, decide } = await finished();
    const handlers = buildHandlers({ db, broadcast: () => {} } as unknown as IpcDeps);
    engine.hold(true);
    await runtime.revise(id, creeks, decide);
    await runtime.pause(id);

    await handlers["project.update"]({ id, description: "Not part of the contract" });
    await runtime.start(id);
    expect(engine.started.at(-1)!.config).toMatchObject({ cacheKey: KEY, revision: true });

    await runtime.pause(id);
    await handlers["project.update"]({ id, targetLanguage: "fr" });
    await runtime.start(id);
    expect(engine.started.at(-1)!.config.cacheKey).not.toBe(KEY);
    expect(engine.started.at(-1)!.config.revision).toBeUndefined();
  });
});
