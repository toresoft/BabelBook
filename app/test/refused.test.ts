import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readEpub } from "../../core/epub/index.ts";
import { buildEpub } from "../../core/test/corpus/build.ts";
import { loadMigrations, migrate, openDatabase } from "../main/db/open.ts";
import { SqliteProjectStore } from "../main/db/store.ts";
import { buildHandlers, type IpcDeps } from "../main/ipc.ts";
import { createProject } from "../main/projects/create.ts";
import { recutUnits } from "../main/projects/recut.ts";
import { buildReport } from "../main/report/build.ts";
import { CONTRACT } from "../main/run/cache-key.ts";
import { makeMachineHost } from "../main/run/machine-host.ts";
import { makeRunRuntime } from "../main/run/runtime.ts";
import { engineInProcess, obedient } from "./engine-in-process.ts";

/** What an older version keyed the book under: see `revise.test.ts`. */
const KEY = "key-of-an-older-prompt";

const NOTE = "<!--PROD: Uncomment the following sentence if appropriate-->";

const restore: Array<() => void> = [];
afterEach(() => { while (restore.length > 0) restore.pop()?.(); });

/**
 * A book as an older version left it: every unit translated but the one whose
 * paragraph carries a comment, which that version could not touch — and
 * refused, for that one, at the very last step.
 */
async function refused() {
  const dir = await mkdtemp(join(tmpdir(), "babelbook-refused-"));
  const db = openDatabase(":memory:");
  migrate(db, loadMigrations("app/main/db/migrations"));
  db.exec(`
    INSERT INTO provider (id, name, route, headers, options)
    VALUES ('pv1', 'Acme', 'openai-compatible', '{}', '{}');
    INSERT INTO provider_model (id, provider_id, model_id, display_name)
    VALUES ('pm1', 'pv1', 'm1', 'M1');
  `);
  const epubPath = join(dir, "book.epub");
  await writeFile(epubPath, await buildEpub({
    title: "Refused", language: "en",
    documents: [{
      path: "OEBPS/c1.xhtml",
      xhtml: `<p>The hills were quiet.</p><p>All rights reserved.${NOTE} Printed here.</p>`,
    }],
  }));
  const { id } = await createProject(db, dir, {
    epubPath, targetLanguage: "it", providerId: "pv1", modelId: "m1",
  });

  const store = new SqliteProjectStore(db, id);
  const units = await store.units();
  const noted = units.find((unit) => unit.raw.includes(NOTE))!;
  db.prepare(`
    UPDATE unit SET state = 'uncomposable', reason = 'unsupported-content',
                    source_text = 'All rights reserved. Printed here.', placeholders = '[]'
     WHERE project_id = ? AND unit_id = ?
  `).run(id, noted.id);
  for (const unit of units) {
    if (unit.id === noted.id) continue;
    await store.putTranslation({
      unitId: unit.id, text: `PRIMA ${unit.source}`, cacheKey: KEY,
      attempts: 1, outcome: "translated",
    });
  }
  // A name the registry settled on and one translation does not follow: what a
  // second reconciliation would find, and pay for, at every resume.
  await store.putObserved(KEY, { source: "hills", target: "colli", unitId: noted.id, occurrences: 1 });

  // Both together, as a run writes them and as the migration left older books.
  db.prepare(`UPDATE project SET cache_key = ?, cache_contract = ${CONTRACT} WHERE id = ?`).run(KEY, id);
  const engine = engineInProcess(db, obedient());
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
  // Written by hand: this version no longer refuses a book for this, and what
  // is being tested is the books an older one did refuse.
  db.prepare(`
    INSERT INTO project_phase_result (project_id, phase, cache_key, result_json)
    VALUES (?, 'compose', ?, '{"status":"failed"}')
  `).run(id, KEY);
  host.send({ type: "FAIL", reason: "GATE_REFUSED" });
  expect(stateOf(db, id)).toBe("failed");
  return { db, id, runtime, engine, noted };
}

const stateOf = (db: DatabaseSync, id: string): string =>
  (db.prepare("SELECT state FROM project WHERE id = ?").get(id) as { state: string }).state;

/**
 * Production break: "resume" on a refused book either changed nothing — nine
 * times in a row, on one of them — or, after an update that reworded the
 * prompt, would have translated the whole book a second time to change nothing.
 */
describe("a book the gate refused", () => {
  it("is finished by resuming it, at the price of the paragraph that was missing", async () => {
    const { db, id, runtime, engine, noted } = await refused();

    await runtime.start(id);
    await vi.waitFor(() => expect(stateOf(db, id)).toBe("done"));

    expect(engine.asked).toEqual([noted.id]);
    const { json } = db.prepare(
      "SELECT result_json AS json FROM project_phase_result WHERE project_id = ? AND phase = 'compose'",
    ).get(id) as { json: string };
    const { outputPath } = JSON.parse(json) as { outputPath: string };
    const chapter = (await readEpub(await readFile(outputPath))).get("OEBPS/c1.xhtml")!.toString("utf8");
    expect(chapter).toContain("PRIMA The hills were quiet.");
    expect(chapter).toContain(`[FAKE] All rights reserved.${NOTE} Printed here.`);
  });

  /** The dialog said the translations would stop counting, and somebody said yes. */
  it("is translated again when the reader has since chosen another model", async () => {
    const { db, id, runtime, engine } = await refused();
    db.exec(`INSERT INTO provider_model (id, provider_id, model_id, display_name)
             VALUES ('pm2', 'pv1', 'm2', 'M2')`);

    await buildHandlers({ db, broadcast: () => {} } as unknown as IpcDeps)["project.update"]({
      id, providerId: "pv1", modelId: "m2",
    });
    engine.hold(true);
    await runtime.start(id);

    expect(engine.started.at(-1)!.config.cacheKey).not.toBe(KEY);
    expect(engine.started.at(-1)!.config.onlyMissing).toBeUndefined();
  });

  /**
   * A translation that died halfway is another matter. The versions in the key
   * exist to say that work made under older instructions is not worth mixing
   * with new, and half a book is exactly where the two would mix.
   */
  it("does not extend that to a book whose translation never got to the end", async () => {
    const { db, id, runtime, engine } = await refused();
    db.prepare("DELETE FROM project_phase_result WHERE project_id = ? AND phase = 'compose'").run(id);

    engine.hold(true);
    await runtime.start(id);

    expect(engine.started.at(-1)!.config.cacheKey).not.toBe(KEY);
  });
});

/**
 * Not every paragraph can be put back, and a book of twenty-eight thousand is
 * not refused for six. It is finished, called incomplete, and says which.
 */
describe("a paragraph nobody can put back", () => {
  async function finished() {
    const dir = await mkdtemp(join(tmpdir(), "babelbook-untouched-"));
    const db = openDatabase(":memory:");
    migrate(db, loadMigrations("app/main/db/migrations"));
    db.exec(`
      INSERT INTO provider (id, name, route, headers, options)
      VALUES ('pv1', 'Acme', 'openai-compatible', '{}', '{}');
      INSERT INTO provider_model (id, provider_id, model_id, display_name)
      VALUES ('pm1', 'pv1', 'm1', 'M1');
    `);
    const epubPath = join(dir, "book.epub");
    await writeFile(epubPath, await buildEpub({
      title: "Untouched", language: "en",
      documents: [{
        path: "OEBPS/c1.xhtml",
        xhtml: "<p>The hills were quiet.</p><p>When <![CDATA[a < b]]> they were not.</p>",
      }],
    }));
    const { id } = await createProject(db, dir, {
      epubPath, targetLanguage: "it", providerId: "pv1", modelId: "m1",
    });
    db.prepare("UPDATE project SET auto_accept_terms = 1, auto_accept_exclusions = 1 WHERE id = ?").run(id);
    const engine = engineInProcess(db, obedient());
    restore.push(engine.restore);
    const runtime = makeRunRuntime({
      db, settings: () => ({ concurrency: 1 }), backendSpec: () => ({ kind: "fake" }), broadcast: () => {},
    });
    await runtime.start(id);
    await vi.waitFor(() => expect(["done", "incomplete", "failed"]).toContain(stateOf(db, id)));
    return { db, id, runtime };
  }

  it("leaves the book incomplete, and the report says which one it was", async () => {
    const { db, id } = await finished();

    expect(stateOf(db, id)).toBe("incomplete");
    const { runId } = db.prepare("SELECT id AS runId FROM run WHERE project_id = ?").get(id) as { runId: string };
    const report = buildReport(db, id, runId);
    expect(report.status).toBe("incomplete");
    expect(report.degradations).toEqual([{
      code: "unsupported-content", severity: "degradation", count: 1,
      samples: [{ unitId: "OEBPS/c1.xhtml#2", text: "When a < b they were not." }],
    }]);
  });

  /** A fact about the book as it stands, not a mark against its history. */
  it("stops counting the day it is no longer true", async () => {
    const { db, id, runtime } = await finished();
    db.prepare("UPDATE unit SET state = 'never-translated' WHERE project_id = ? AND state = 'uncomposable'").run(id);

    await runtime.recompose(id);

    expect(stateOf(db, id)).toBe("done");
  });
});

describe("units cut by a version that knew less", () => {
  const row = (db: DatabaseSync, id: string, unitId: string) => db.prepare(
    "SELECT state, reason, source_text AS source, placeholders FROM unit WHERE project_id = ? AND unit_id = ?",
  ).get(id, unitId) as { state: string; reason: string | null; source: string; placeholders: string };

  it("become work, with the marker that puts the comment back", async () => {
    const { db, id, noted } = await refused();

    expect(await recutUnits(db, id)).toBe(1);

    expect(row(db, id, noted.id)).toEqual({
      state: "translate", reason: null, source: noted.source,
      placeholders: JSON.stringify(noted.placeholders),
    });
    expect(await recutUnits(db, id)).toBe(0);
  });

  it("become work whatever they had been refused for", async () => {
    const { db, id, noted } = await refused();
    db.prepare("UPDATE unit SET reason = 'unreliable-range' WHERE project_id = ? AND unit_id = ?")
      .run(id, noted.id);

    expect(await recutUnits(db, id)).toBe(1);
    expect(row(db, id, noted.id).state).toBe("translate");
  });

  /** The range is the unit's identity: another text under it is another book. */
  it("are left alone when the file no longer holds what they describe", async () => {
    const { db, id, noted } = await refused();
    db.prepare("UPDATE unit SET raw_text = 'something else' WHERE project_id = ? AND unit_id = ?")
      .run(id, noted.id);

    expect(await recutUnits(db, id)).toBe(0);
    expect(row(db, id, noted.id).state).toBe("uncomposable");
  });
});
