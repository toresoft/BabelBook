import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { loadMigrations, migrate, openDatabase } from "../main/db/open.ts";
import { buildReport } from "../main/report/build.ts";

/** The project, run and cache key every case of `buildReport` is seeded with. */
const PROJECT = "p1";
const RUN = "r1";
const KEY = "k1";

interface SeedOptions {
  events?: Array<[string, string]>;
  identical?: number;
  translated?: number;
  fellBack?: number;
  compose?: unknown;
  terms?: Array<{ source: string; target: string | null; rule: string }>;
}

function seeded(options: SeedOptions = {}) {
  const {
    events = [], identical = 0, translated = 10, fellBack = 0, compose, terms = [],
  } = options;

  const db = openDatabase(":memory:");
  migrate(db, loadMigrations("app/main/db/migrations"));
  db.prepare(`
    INSERT INTO project (id, filename, title, workspace_path, source_sha256, created_at,
                         target_language, state, layout, cache_key)
    VALUES (?, 'a.epub', 'A', '/w', 'h', '2026-08-24', 'it', 'done', 'reflowable', ?)
  `).run(PROJECT, KEY);
  db.prepare("INSERT INTO project_document (id, project_id, zip_path, spine_order) VALUES ('d1', ?, 'c1.xhtml', 1)").run(PROJECT);
  db.prepare(`
    INSERT INTO run (id, project_id, phase, started_at, tokens_in, tokens_out)
    VALUES (?, ?, 'compose', '2026-08-24', 1000, 500)
  `).run(RUN, PROJECT);

  const unit = db.prepare(`
    INSERT INTO unit (id, project_id, document_id, ordinal, unit_id,
                      range_start, range_end, state, source_text, raw_text)
    VALUES (?,?,?,?,?,?,?,?,?,?)
  `);
  const translation = db.prepare(`
    INSERT INTO translation (id, unit_id, text, cache_key, attempts, outcome) VALUES (?,?,?,?,?,?)
  `);
  for (let at = 1; at <= translated; at++) {
    const source = `Text ${at}`;
    unit.run(`u${at}`, PROJECT, "d1", at, `c1.xhtml#${at}`, at, at + 1, "translate", source, source);
    const outcome = at <= identical ? "identical" : at <= identical + fellBack ? "fell-back" : "translated";
    translation.run(`t${at}`, `u${at}`, outcome === "translated" ? `Testo ${at}` : source,
      KEY, 1, outcome);
  }

  const event = db.prepare(`
    INSERT INTO run_event (id, run_id, at, code, severity, payload_json) VALUES (?,?,?,?,?,?)
  `);
  events.forEach(([code, severity], at) => {
    event.run(`e${at}`, "r1", "2026-08-24", code, severity, "{}");
  });

  const term = db.prepare(`
    INSERT INTO term (id, project_id, source, target, rule, origin, approval_state)
    VALUES (?,?,?,?,?,'extracted','approved')
  `);
  terms.forEach((entry, at) => {
    term.run(`tm${at}`, PROJECT, entry.source, entry.target, entry.rule);
  });

  if (compose !== undefined) {
    db.prepare(`
      INSERT INTO project_phase_result (project_id, phase, cache_key, result_json)
      VALUES (?, 'compose', 'h', ?)
    `).run(PROJECT, JSON.stringify(compose));
  }
  return db;
}

/**
 * Writes one unit's translation, by the unit id the book knows it by.
 *
 * An upsert rather than an update, so a case may rewrite what the seeding
 * wrote; the outcome is `translated`, the only one a rendering counts under.
 */
function putTranslation(db: DatabaseSync, unitId: string, text: string): void {
  db.prepare(`
    INSERT OR REPLACE INTO translation (id, unit_id, text, cache_key, attempts, outcome)
    VALUES ('t-obs-' || ?, (SELECT id FROM unit WHERE project_id = ? AND unit_id = ?), ?, ?, 1, 'translated')
  `).run(unitId, PROJECT, unitId, text, KEY);
}

describe("buildReport", () => {
  it("groups events by code and counts them", () => {
    const report = buildReport(
      seeded({ events: [["document-skipped", "degradation"], ["document-skipped", "degradation"]] }),
      "p1", "r1",
    );

    expect(report.degradations).toEqual([
      expect.objectContaining({ code: "document-skipped", count: 2, severity: "degradation" }),
    ]);
  });

  it("keeps declarations apart from degradations", () => {
    const report = buildReport(seeded({ events: [["author-translate-no", "info"]] }), "p1", "r1");

    // A unit that fell back to its source is a defect; a surface the author
    // marked `translate="no"` is correct behaviour. One list for both teaches
    // the reader to ignore it.
    expect(report.degradations).toEqual([]);
    expect(report.declarations.map((line) => line.code)).toEqual(["author-translate-no"]);
  });

  it("is incomplete when there is any degradation, complete when there is none", () => {
    expect(buildReport(seeded({ events: [["document-skipped", "degradation"]] }), "p1", "r1").status)
      .toBe("incomplete");
    expect(buildReport(seeded(), "p1", "r1").status).toBe("complete");
  });

  it("is failed when the composition gate refused the book", () => {
    const db = seeded({
      compose: {
        status: "failed",
        outputPath: "/w/output/a.it.epub",
        invariants: [{ id: "I17", name: "no unit vanished", ok: false, details: ["c1.xhtml#1"] }],
        epubcheck: { ran: true, messages: [] },
        overlaysRemoved: { overlays: 0, audio: 0 },
      },
    });

    expect(buildReport(db, "p1", "r1")).toMatchObject({
      status: "failed",
      outputPath: "/w/output/a.it.epub",
    });
  });

  it("carries the invariants the composition actually checked", () => {
    const db = seeded({
      compose: {
        status: "complete",
        outputPath: "/w/output/a.it.epub",
        invariants: [{ id: "I1", name: "same documents", ok: true, details: [] }],
        epubcheck: { ran: false, reason: "no-jar", messages: [] },
        overlaysRemoved: { overlays: 2, audio: 3 },
      },
    });
    const report = buildReport(db, "p1", "r1");

    expect(report.invariants).toHaveLength(1);
    expect(report.epubcheck).toMatchObject({ ran: false, reason: "no-jar" });
    expect(report.overlaysRemoved).toEqual({ overlays: 2, audio: 3 });
  });

  it("declares how many paragraphs had their apostrophes and quotes made even", () => {
    const composed = { status: "complete", invariants: [], epubcheck: { ran: false, messages: [] } };
    const report = buildReport(seeded({ compose: { ...composed, typography: { units: 397 } } }), PROJECT, RUN);
    expect(report.declarations).toEqual([
      { code: "typography-unified", severity: "info", count: 397, samples: [] },
    ]);
    // Declared, not held against the book.
    expect(report.status).toBe("complete");

    // A book composed before this existed says nothing about it.
    expect(buildReport(seeded({ compose: composed }), PROJECT, RUN).declarations).toEqual([]);
    expect(buildReport(seeded({ compose: { ...composed, typography: { units: 0 } } }), PROJECT, RUN).declarations)
      .toEqual([]);
  });

  it("says the composition never ran instead of inventing a verdict", () => {
    const report = buildReport(seeded(), "p1", "r1");

    expect(report.invariants).toEqual([]);
    expect(report.epubcheck.ran).toBe(false);
    expect(report.outputPath).toBeNull();
  });

  it("warns when too many translations are identical to the source", () => {
    // Above five per cent it is the symptom of a model handing the input back,
    // which nobody notices by reading a page.
    expect(buildReport(seeded({ identical: 6 }), "p1", "r1").identicalWarning).toBe(true);
    expect(buildReport(seeded({ identical: 0 }), "p1", "r1").identicalWarning).toBe(false);
  });

  it("counts what happened to the units, fallbacks apart from the rest", () => {
    const report = buildReport(seeded({ identical: 2, fellBack: 3 }), "p1", "r1");

    expect(report.units).toMatchObject({
      total: 10, translated: 10, identical: 2, fellBack: 3,
    });
  });

  it("reports the tokens the run actually spent", () => {
    expect(buildReport(seeded(), "p1", "r1").cost)
      .toMatchObject({ tokensIn: 1000, tokensOut: 500 });
  });

  it("prices the run from the tokens spent and the model's saved price", () => {
    const db = seeded();
    db.prepare("UPDATE run SET cost = 0.02 WHERE id = 'r1'").run();
    expect(buildReport(db, "p1", "r1").cost)
      .toMatchObject({ tokensIn: 1000, tokensOut: 500, amount: 0.02 });
    // Nothing priced, nothing claimed: an unpriced run keeps its tokens and
    // says no money, which is what it always did.
    expect(buildReport(seeded(), "p1", "r1").cost).toMatchObject({ amount: null });
  });

  it("measures how well the terminology was honoured, and says when it cannot", () => {
    const respected = buildReport(
      seeded({ terms: [{ source: "Text", target: "Testo", rule: "must" }] }), "p1", "r1",
    );
    expect(respected.terms).toMatchObject({ active: 1 });
    expect(respected.terms.adherence).toMatchObject({ checked: 10, respected: 10 });

    // No terms is not the same fact as "every term was honoured".
    expect(buildReport(seeded(), "p1", "r1").terms.adherence).toBeNull();
  });

  it("notices a term the translation did not honour", () => {
    const report = buildReport(
      seeded({ terms: [{ source: "Text", target: "Nanerottolo", rule: "must" }] }), "p1", "r1",
    );

    expect(report.terms.adherence!.respected).toBe(0);
  });

  it("declares the renderings the run imposed on itself", () => {
    const db = seeded();
    db.prepare(`
      INSERT INTO observed_term (cache_key, source, target, unit_id, occurrences)
      VALUES (?, ?, ?, ?, ?)
    `).run(KEY, "Shire", "Contea", "c1.xhtml#1", 12);

    const report = buildReport(db, PROJECT, RUN);

    expect(report.observed.terms).toEqual([
      { source: "Shire", target: "Contea", unitId: "c1.xhtml#1", occurrences: 12 },
    ]);
  });

  it("counts how much of the book agreed before reconciliation", () => {
    const db = seeded();
    db.prepare(`
      INSERT INTO observed_term (cache_key, source, target, unit_id, occurrences)
      VALUES (?, ?, ?, ?, ?)
    `).run(KEY, "Shire", "Contea", "c1.xhtml#1", 2);
    // Two units carry the term; only one renders it as the registry does. The
    // seeding writes "Text N" sources, so the two units' sources must carry
    // the term for the count to have something to count.
    db.prepare(`
      UPDATE unit SET source_text = 'The Shire.'
       WHERE project_id = ? AND unit_id IN ('c1.xhtml#1', 'c1.xhtml#2')
    `).run(PROJECT);
    putTranslation(db, "c1.xhtml#1", "La Contea è verde.");
    putTranslation(db, "c1.xhtml#2", "Ritorno alla Terra.");

    expect(buildReport(db, PROJECT, RUN).observed.consistency)
      .toEqual({ checked: 2, agreed: 1 });
  });

  it("reports the snapshot the reconciliation took, not the table it cured", () => {
    const db = seeded();
    db.prepare(`
      INSERT INTO observed_term (cache_key, source, target, unit_id, occurrences)
      VALUES (?, ?, ?, ?, ?)
    `).run(KEY, "Shire", "Contea", "c1.xhtml#1", 2);
    db.prepare(`
      UPDATE unit SET source_text = 'The Shire.'
       WHERE project_id = ? AND unit_id IN ('c1.xhtml#1', 'c1.xhtml#2')
    `).run(PROJECT);
    // The reconciliation cured the disagreeing unit, so the live table now
    // agrees everywhere — two of two. The count it carried on its event is
    // the only record of how big the problem was.
    putTranslation(db, "c1.xhtml#1", "La Contea è verde.");
    putTranslation(db, "c1.xhtml#2", "Ritorno alla Contea.");
    db.prepare(`
      INSERT INTO run_event (id, run_id, at, code, severity, payload_json)
      VALUES ('e-rec', ?, '2026-08-24', 'reconciling', 'info', ?)
    `).run(RUN, JSON.stringify({
      units: 1, terms: ["Shire"], consistency: { checked: 2, agreed: 1 },
    }));

    expect(buildReport(db, PROJECT, RUN).observed.consistency)
      .toEqual({ checked: 2, agreed: 1 });
  });

  it("says nothing when the run recorded no renderings", () => {
    expect(buildReport(seeded(), PROJECT, RUN).observed)
      .toEqual({ terms: [], consistency: null });
  });

  it("carries codes, never sentences", () => {
    const report = buildReport(seeded({ fellBack: 1 }), "p1", "r1");

    // The phrases are composed by the interface from its catalogue. It is also
    // what makes a report comparable: two different books produce the same codes.
    expect(JSON.stringify(report)).not.toMatch(/fell back to the source/i);
  });
});
