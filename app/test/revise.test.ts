import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readEpub } from "../../core/epub/index.ts";
import type { LlmBackend } from "../../core/ports.ts";
import { buildEpub } from "../../core/test/corpus/build.ts";
import { loadMigrations, migrate, openDatabase } from "../main/db/open.ts";
import { SqliteProjectStore } from "../main/db/store.ts";
import { createProject } from "../main/projects/create.ts";
import { projectDetail } from "../main/projects/detail.ts";
import { buildReport } from "../main/report/build.ts";
import { makeMachineHost } from "../main/run/machine-host.ts";
import { makeRunRuntime } from "../main/run/runtime.ts";
import { buildHandlers, type IpcDeps } from "../main/ipc.ts";
import { decideTerms } from "../main/terms/approve.ts";
import { engineInProcess, obedient } from "./engine-in-process.ts";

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

/** A book translated, composed and closed under a key nobody would compute today. */
async function finished(backend: LlmBackend = obedient()) {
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
        xhtml: "<p>They reached the creek.</p><p>The hills were quiet all day.</p><p>A creek again.</p>",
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

  const engine = engineInProcess(db, backend);
  restore.push(engine.restore);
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
    expect(text).toContain("PRIMA The hills were quiet all day.");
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
  it("becomes a new translation when the book's own contract changes under it", async () => {
    const { db, id, runtime, engine, creeks, decide } = await finished();
    const handlers = buildHandlers({ db, broadcast: () => {} } as unknown as IpcDeps);
    engine.hold(true);
    await runtime.revise(id, creeks, decide);
    await runtime.pause(id);

    await handlers["project.update"]({ id, description: "Not part of the contract" });
    await runtime.start(id);
    expect(engine.started.at(-1)!.config).toMatchObject({ cacheKey: KEY, onlyMissing: true });

    await runtime.pause(id);
    await handlers["project.update"]({ id, targetLanguage: "fr" });
    await runtime.start(id);
    expect(engine.started.at(-1)!.config.cacheKey).not.toBe(KEY);
    expect(engine.started.at(-1)!.config.onlyMissing).toBeUndefined();
  });
});

/**
 * Production break: a book that missed one paragraph in ten thousand ended
 * «Incompleto» and stayed so. Nothing on the screen asked for that paragraph
 * again, and the event that recorded it counted against the book for ever.
 */
describe("the paragraphs a finished book was left without", () => {
  /** The second paragraph fell back, and the book was composed around it. */
  async function incomplete(backend?: LlmBackend) {
    const book = await finished(backend);
    const { db, id, runtime, units } = book;
    const left = units[1]!;
    db.prepare(`
      UPDATE translation SET text = ?, outcome = 'fell-back'
       WHERE unit_id = (SELECT id FROM unit WHERE project_id = ? AND unit_id = ?)
    `).run(left.source, id, left.id);
    db.prepare("INSERT INTO run (id, project_id, phase, started_at) VALUES ('r-first', ?, 'translate', '2026-08-24')")
      .run(id);
    db.exec(`INSERT INTO run_event (id, run_id, at, code, severity, payload_json)
             VALUES ('e-first', 'r-first', '2026-08-24', 'unit-fell-back', 'degradation', '{}')`);
    await runtime.recompose(id);
    expect(stateOf(db, id)).toBe("incomplete");
    return { ...book, left };
  }

  const latestReport = (db: DatabaseSync, id: string) => {
    const run = db.prepare("SELECT id FROM run WHERE project_id = ? ORDER BY started_at DESC LIMIT 1")
      .get(id) as { id: string };
    return buildReport(db, id, run.id);
  };

  it("are asked for again, and nothing else is, and then the book is done", async () => {
    const { db, id, runtime, engine, left } = await incomplete();
    expect(projectDetail(db, id)!.leftover).toBe(1);

    await runtime.retry(id, "leftover");
    await vi.waitFor(() => expect(stateOf(db, id)).toBe("done"));

    expect(engine.asked).toEqual([left.id]);
    const text = await chapter(db, id);
    expect(text).toContain("[FAKE] The hills were quiet all day.");
    expect(text).toContain("PRIMA They reached the creek.");
    expect(projectDetail(db, id)!.leftover).toBe(0);
    expect(latestReport(db, id)).toMatchObject({ status: "complete", degradations: [] });
  });

  it("leave the book incomplete, and the way open, when the model fails them again", async () => {
    const mute: LlmBackend = {
      call: async () => ({
        text: "UNITS 0\n\nEND", tokensIn: 1, tokensOut: 1, reasoningTokens: 0, finishReason: "stop",
      }),
    };
    const { db, id, runtime, engine, left } = await incomplete(mute);

    await runtime.retry(id, "leftover");
    await vi.waitFor(() => expect(runtime.active).toBeNull());

    expect(new Set(engine.asked)).toEqual(new Set([left.id]));
    expect(stateOf(db, id)).toBe("incomplete");
    expect(projectDetail(db, id)!.leftover).toBe(1);
    expect(await chapter(db, id)).toContain("The hills were quiet all day.");
  });

  it("are not the ones that only look wrong, which have a button of their own", async () => {
    const { db, id, runtime, engine, units } = await finished();
    db.prepare(`
      UPDATE translation SET text = 'x'
       WHERE unit_id = (SELECT id FROM unit WHERE project_id = ? AND unit_id = ?)
    `).run(id, units[1]!.id);
    expect(projectDetail(db, id)).toMatchObject({ leftover: 0, doubtful: 1 });
    await expect(runtime.retry(id, "leftover")).rejects.toMatchObject({ code: "NOTHING_LEFT" });

    await runtime.retry(id, "doubtful");
    await vi.waitFor(() => expect(stateOf(db, id)).toBe("done"));

    expect(engine.asked).toEqual([units[1]!.id]);
    expect(projectDetail(db, id)!.doubtful).toBe(0);
  });

  it("are refused by name when there are none", async () => {
    const { db, id, runtime, engine } = await finished();

    await expect(runtime.retry(id, "leftover")).rejects.toMatchObject({ code: "NOTHING_LEFT" });

    expect(stateOf(db, id)).toBe("done");
    expect(engine.started).toEqual([]);
  });

  /** `revise` drops the rows of a stopped book and leaves it stopped: not what was asked here. */
  it("are not touched in a book that is merely stopped", async () => {
    const { db, id, runtime, engine, units } = await incomplete();
    engine.hold(true);
    await runtime.retry(id, "leftover");
    await expect(runtime.retry(id, "leftover")).rejects.toMatchObject({ code: "ALREADY_RUNNING" });
    await runtime.pause(id);
    db.prepare(`
      UPDATE translation SET outcome = 'fell-back'
       WHERE unit_id = (SELECT id FROM unit WHERE project_id = ? AND unit_id = ?)
    `).run(id, units[0]!.id);
    const before = held(db, id);

    await expect(runtime.retry(id, "leftover")).rejects.toMatchObject({ code: "RUN_STATE_PAUSED" });

    expect(held(db, id)).toBe(before);
    expect(stateOf(db, id)).toBe("paused");
  });
});
