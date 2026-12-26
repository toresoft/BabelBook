import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { loadMigrations, migrate, openDatabase } from "../main/db/open.ts";
import { projectDetail } from "../main/projects/detail.ts";
import { buildReport } from "../main/report/build.ts";
import { unitsLeft, unitsToRetry } from "../main/run/left.ts";

const ENGLISH = "They walked along the river and did not say a word to each other until it was dark.";

interface Row {
  id: string;
  source?: string;
  state?: string;
  forced?: string;
  /** Absent when nobody ever translated it. */
  text?: string;
  outcome?: "translated" | "identical" | "fell-back";
  key?: string;
}

/** A finished English book going into Italian, holding whatever a case says. */
function book(rows: Row[], state = "incomplete"): DatabaseSync {
  const db = openDatabase(":memory:");
  migrate(db, loadMigrations("app/main/db/migrations"));
  db.prepare(`
    INSERT INTO project (id, filename, title, workspace_path, source_sha256, created_at,
                         source_language, target_language, state, layout, cache_key, cache_contract)
    VALUES ('p1', 'a.epub', 'A', '/w', 'h', '2026-08-24', 'en', 'it', ?, 'reflowable', 'k1',
            json_array('m1', 'off', 'en', 'it'))
  `).run(state);
  db.exec("INSERT INTO project_document (id, project_id, zip_path, spine_order) VALUES ('d1', 'p1', 'c1.xhtml', 1)");
  db.exec("INSERT INTO run (id, project_id, phase, started_at) VALUES ('r1', 'p1', 'compose', '2026-08-24')");
  rows.forEach((row, at) => {
    const source = row.source ?? ENGLISH;
    db.prepare(`
      INSERT INTO unit (id, project_id, document_id, ordinal, unit_id, range_start, range_end,
                        state, forced_state, source_text, raw_text)
      VALUES (?, 'p1', 'd1', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.id, at + 1, row.id, at, at + 1, row.state ?? "translate", row.forced ?? null, source, source);
    if (row.outcome === undefined) return;
    db.prepare(`
      INSERT INTO translation (id, unit_id, text, cache_key, attempts, outcome) VALUES (?, ?, ?, ?, 1, ?)
    `).run(`t-${row.id}`, row.id, row.text ?? source, row.key ?? "k1", row.outcome);
  });
  return db;
}

const done: Row = { id: "done", text: "Camminarono lungo il fiume.", outcome: "translated" };

/**
 * One answer to one question — which paragraphs of a finished book are still
 * in the language it came from — read by the state, the report and the button.
 */
describe("the paragraphs a finished book was left without", () => {
  it("are the ones that fell back, came back as they were, or were never asked for", () => {
    const db = book([
      done,
      { id: "fell", outcome: "fell-back" },
      { id: "same", outcome: "identical" },
      { id: "never" },
      { id: "forced", state: "code", forced: "translate" },
    ]);

    expect(unitsLeft(db, "p1").map((unit) => unit.unitId)).toEqual(["fell", "same", "never", "forced"]);
  });

  it("are not the ones that read the same in both languages, nor the ones nobody meant to translate", () => {
    const db = book([
      { id: "name", source: "Rivendell", outcome: "identical" },
      { id: "command", source: ENGLISH, state: "maybe-code", outcome: "identical" },
      { id: "code", source: "npm install", state: "code" },
      { id: "verdict", state: "translate", forced: "code" },
      { id: "broken", state: "uncomposable" },
    ]);

    expect(unitsLeft(db, "p1")).toEqual([]);
  });

  it("are looked for in the current translation and in no other", () => {
    const db = book([{ id: "old", text: "Camminarono.", outcome: "translated", key: "k0" }]);

    expect(unitsLeft(db, "p1").map((unit) => unit.unitId)).toEqual(["old"]);
  });

  /** A book stopped halfway has not left them behind: it has not got to them. */
  it("do not include what a run still has ahead of it", () => {
    const db = book([{ id: "fell", outcome: "fell-back" }, { id: "ahead" }], "paused");

    expect(unitsLeft(db, "p1").map((unit) => unit.unitId)).toEqual(["fell"]);
  });

  /** Asked again they would come back in the other language, in the middle of the book. */
  it("cannot be retried once the book's own destination has changed", () => {
    const db = book([{ id: "fell", outcome: "fell-back" }]);
    expect(unitsToRetry(db, "p1")).toEqual(["fell"]);

    db.exec("UPDATE project SET target_language = 'fr'");
    expect(unitsToRetry(db, "p1")).toEqual([]);
    expect(unitsLeft(db, "p1")).toHaveLength(1);
  });

  it("are counted for the book's own screen, and only when it can ask for them", () => {
    const rows: Row[] = [done, { id: "fell", outcome: "fell-back" }];

    expect(projectDetail(book(rows, "incomplete"), "p1")!.leftover).toBe(1);
    expect(projectDetail(book(rows, "done"), "p1")!.leftover).toBe(1);
    // The resume on offer there does them already.
    expect(projectDetail(book(rows, "paused"), "p1")!.leftover).toBe(0);
  });

  it("are named in the report, with the words a reader can recognise", () => {
    const report = buildReport(book([done, { id: "fell", outcome: "fell-back" }]), "p1", "r1");

    expect(report.degradations).toEqual([{
      code: "unit-fell-back", severity: "degradation", count: 1,
      samples: [{ unitId: "fell", text: ENGLISH }],
    }]);
    expect(report.status).toBe("incomplete");
  });

  /** The event is what happened that day; the book has moved on since. */
  it("are read from the book and not from what a run once said of it", () => {
    const db = book([done], "done");
    db.exec(`INSERT INTO run_event (id, run_id, at, code, severity, payload_json)
             VALUES ('e1', 'r1', '2026-08-24', 'unit-fell-back', 'degradation', '{}')`);

    const report = buildReport(db, "p1", "r1");
    expect(report.degradations).toEqual([]);
    expect(report.status).toBe("complete");
  });
});
