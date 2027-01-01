import { describe, expect, it } from "vitest";
import { loadMigrations, migrate, openDatabase } from "../main/db/open.ts";
import { addManualTerm, decideTerms, listTerms, promoteToGlossary } from "../main/terms/approve.ts";
import { previewInvalidation } from "../main/terms/invalidate.ts";

function seeded() {
  const db = openDatabase(":memory:");
  migrate(db, loadMigrations("app/main/db/migrations"));
  db.prepare(`
    INSERT INTO project (id, filename, title, workspace_path, source_sha256, created_at,
                         target_language, state)
    VALUES ('p1','a.epub','A','/w','h','2026-08-24','it','waiting-terms')
  `).run();

  const term = db.prepare(`
    INSERT INTO term (id, project_id, source, target, rule, origin, approval_state, sense)
    VALUES (?,?,?,?,?,?,?,?)
  `);
  term.run("t1", "p1", "Rivendell", null, "dnt", "extracted", "pending", null);
  term.run("t2", "p1", "dwarf", "nano", "must", "extracted", "pending", "the fantasy people");
  // A third rule exists and is the most common one in real glossaries; a
  // fixture with only the two the plan knew about would let `prefer` break
  // anywhere downstream without a test noticing.
  term.run("t3", "p1", "hobbit", "hobbit", "prefer", "extracted", "pending", null);

  db.prepare(`
    INSERT INTO glossary (id, name, description, source_language, target_language, version)
    VALUES ('g1','fantasy','Epic fantasy','en','it',1)
  `).run();
  return db;
}

describe("terms", () => {
  it("lists what is pending, with what the user needs to judge it", () => {
    const pending = listTerms(seeded(), "p1").filter((term) => term.approval === "pending");

    expect(pending).toHaveLength(3);
    expect(pending.find((term) => term.id === "t2")).toMatchObject({
      source: "dwarf", target: "nano", rule: "must", sense: "the fantasy people",
    });
  });

  /**
   * The number on the screen and the units a change undoes have to be the same
   * number, or the reader approves one price and pays another.
   */
  it("says a term appears in as many units as changing it would undo", () => {
    const db = seeded();
    const unit = db.prepare(`
      INSERT INTO unit (id, project_id, document_id, unit_id, ordinal, state, source_text, raw_text,
                        range_start, range_end)
      VALUES (?, 'p1', 'd1', ?, ?, 'translate', ?, ?, 0, 1)
    `);
    db.exec("INSERT INTO project_document (id, project_id, zip_path, spine_order) VALUES ('d1','p1','c1.xhtml',1)");
    ["The dwarf came.", "Dwarfs sang.", "A dwarfish hall."].forEach((text, at) =>
      unit.run(`u${at}`, `c1.xhtml#${at}`, at, text, text));

    expect(listTerms(db, "p1").find((term) => term.id === "t2")?.occurrences).toBe(2);
    expect(previewInvalidation(db, "p1", ["t2"]).units).toEqual(["c1.xhtml#0", "c1.xhtml#1"]);
  });

  // Production break: the gate asks the user to rule on a bare word.
  it("carries the sentence each candidate came from, when the extraction kept one", () => {
    const db = seeded();
    db.prepare(`
      INSERT INTO project_phase_result (project_id, phase, cache_key, result_json)
      VALUES ('p1','candidates','k1',?)
    `).run(JSON.stringify({
      candidates: [{ source: "Rivendell", context: "The road to Rivendell was long." }],
      open: [], discarded: 0, abstained: false,
    }));

    const listed = listTerms(db, "p1");
    expect(listed.find((term) => term.id === "t1")?.context)
      .toBe("The road to Rivendell was long.");
    // A term nobody extracted never had a sentence, and does not pretend to.
    expect(listed.find((term) => term.id === "t2")?.context).toBeNull();
    expect(listed.find((term) => term.id === "t1")?.excerpt)
      .toEqual({ before: "The road to ", term: "Rivendell", after: " was long." });
    expect(listed.find((term) => term.id === "t2")?.excerpt).toBeNull();
  });

  it("records a decision and the edited rendering together", () => {
    const db = seeded();
    const counts = decideTerms(db, "p1", [
      { id: "t1", approval: "approved" },
      { id: "t2", approval: "approved", target: "nanerottolo" },
    ]);

    expect(counts).toEqual({ approved: 2, rejected: 0 });
    expect(listTerms(db, "p1").find((term) => term.id === "t2")?.target).toBe("nanerottolo");
  });

  it("changes the rule when the user disagrees with the one proposed", () => {
    const db = seeded();
    decideTerms(db, "p1", [{ id: "t3", approval: "approved", rule: "must" }]);

    expect(listTerms(db, "p1").find((term) => term.id === "t3")?.rule).toBe("must");
  });

  it("keeps a rejected term instead of deleting it, so it is not proposed again", () => {
    const db = seeded();
    decideTerms(db, "p1", [{ id: "t1", approval: "rejected" }]);

    expect(listTerms(db, "p1").find((term) => term.id === "t1")?.approval).toBe("rejected");
  });

  /**
   * At the gate every press is saved as it is made, so the way back from one
   * made by mistake has to be a decision like the others.
   */
  it("takes a verdict back, and keeps the rendering that was written with it", () => {
    const db = seeded();
    decideTerms(db, "p1", [{ id: "t2", approval: "approved", target: "nanerottolo" }]);

    expect(decideTerms(db, "p1", [{ id: "t2", approval: "pending" }])).toEqual({ approved: 0, rejected: 0 });
    expect(listTerms(db, "p1").find((term) => term.id === "t2"))
      .toMatchObject({ approval: "pending", target: "nanerottolo" });
  });

  it("decides all of them or none, so a half-approved gate cannot be saved", () => {
    const db = seeded();

    expect(() => decideTerms(db, "p1", [
      { id: "t1", approval: "approved" },
      { id: "ghost", approval: "approved" },
    ])).toThrow(/TERM_UNKNOWN/);
    expect(listTerms(db, "p1").find((term) => term.id === "t1")?.approval).toBe("pending");
  });

  it("accepts a term the user typed, already approved", () => {
    const db = seeded();
    const term = addManualTerm(db, "p1", { source: "Bag End", target: null, rule: "dnt", note: null });

    expect(term).toMatchObject({ origin: "manual", approval: "approved", source: "Bag End" });
  });

  /**
   * The note is written by the extraction about the rendering it proposed. On
   * a real book `Beast` was changed to `belva` and went on being sent with
   * "keep as Beast" beside it: two orders in one line, and half the paragraphs
   * followed the wrong one.
   */
  describe("a note about the rendering that was replaced", () => {
    const noted = () => {
      const db = seeded();
      db.prepare("UPDATE term SET note = 'nickname of the plane; keep as Rivendell' WHERE id = 't1'").run();
      return db;
    };
    const note = (db: ReturnType<typeof seeded>) =>
      (db.prepare("SELECT note FROM term WHERE id = 't1'").get() as { note: string | null }).note;

    it("goes with it when the term is rendered another way", () => {
      const db = noted();
      decideTerms(db, "p1", [{ id: "t1", approval: "approved", target: "Gran Burrone", rule: "must" }]);

      expect(note(db)).toBeNull();
    });

    it("stays when the term is approved as it was proposed", () => {
      const db = noted();
      // The screen writes an empty rendering where the table holds none.
      decideTerms(db, "p1", [{ id: "t1", approval: "approved", target: "", rule: "dnt" }]);

      expect(note(db)).toBe("nickname of the plane; keep as Rivendell");
    });

    it("gives way to a note that comes with the change", () => {
      const db = noted();
      decideTerms(db, "p1", [{ id: "t1", approval: "approved", target: "Forra", rule: "must", note: "the valley" }]);

      expect(note(db)).toBe("the valley");
    });

    /**
     * A book changed before the note learnt to go still carries it, and
     * approving the term again was the obvious way to insist: it changed
     * nothing, and the next request went out with the same two orders.
     */
    describe("and is still there when the term is approved again", () => {
      const again = (term: { target: string | null; rule: string; note?: string }) => {
        const db = noted();
        db.prepare(`
          INSERT INTO project_phase_result (project_id, phase, cache_key, result_json, created_at)
          VALUES ('p1', 'candidates', 'k1', ?, '2026-08-24')
        `).run(JSON.stringify({
          candidates: [{ source: "Rivendell", rule: "dnt", note: "nickname of the plane; keep as Rivendell" }],
        }));
        db.prepare("UPDATE term SET approval_state = 'approved', target = ?, rule = ?, note = ? WHERE id = 't1'")
          .run(term.target, term.rule, term.note ?? "nickname of the plane; keep as Rivendell");
        decideTerms(db, "p1", [{ id: "t1", approval: "approved" }]);
        return note(db);
      };

      it("goes, because it was written about another rendering", () => {
        expect(again({ target: "Gran Burrone", rule: "must" })).toBeNull();
      });

      it("stays while the term is rendered as it was proposed", () => {
        expect(again({ target: "", rule: "dnt" })).toBe("nickname of the plane; keep as Rivendell");
      });

      it("stays when somebody else wrote it", () => {
        expect(again({ target: "Gran Burrone", rule: "must", note: "the valley" })).toBe("the valley");
      });
    });
  });

  /**
   * What the run chose by itself is sent to every later request as "rendered
   * as … elsewhere in this book", so it has to yield to whoever decides after.
   */
  describe("a rendering the run had chosen for itself", () => {
    const chosen = () => {
      const db = seeded();
      db.prepare("UPDATE project SET cache_key = 'k1' WHERE id = 'p1'").run();
      const observed = db.prepare(`
        INSERT INTO observed_term (cache_key, source, target, unit_id, occurrences) VALUES (?,?,?,'c1#0',3)
      `);
      observed.run("k1", "Rivendell", "Rivendell");
      observed.run("k1", "The Rivendell Road", "La strada di Rivendell");
      observed.run("k1", "Bilbo", "Bilbo");
      observed.run("k2", "Rivendell", "Rivendell");
      return db;
    };
    const left = (db: ReturnType<typeof seeded>) =>
      (db.prepare("SELECT cache_key AS k, source FROM observed_term ORDER BY k, source").all() as unknown as
        Array<{ k: string; source: string }>).map((row) => `${row.k} ${row.source}`);

    it("is forgotten where it contradicts the change, also inside a longer name", () => {
      const db = chosen();
      decideTerms(db, "p1", [{ id: "t1", approval: "approved", target: "Gran Burrone", rule: "must" }]);

      expect(left(db)).toEqual(["k1 Bilbo", "k2 Rivendell"]);
    });

    it("is kept where it already says what was decided", () => {
      const db = chosen();
      decideTerms(db, "p1", [{ id: "t1", approval: "approved" }]);

      expect(left(db)).toEqual(["k1 Bilbo", "k1 Rivendell", "k1 The Rivendell Road", "k2 Rivendell"]);
    });

    it("is kept when the term is rejected, which decides nothing about it", () => {
      const db = chosen();
      decideTerms(db, "p1", [{ id: "t1", approval: "rejected", target: "Gran Burrone", rule: "must" }]);

      expect(left(db)).toContain("k1 Rivendell");
    });

    it("yields to a term the user types in, too", () => {
      const db = chosen();
      addManualTerm(db, "p1", { source: "Bilbo", target: "Bilbone", rule: "must", note: null });

      expect(left(db)).not.toContain("k1 Bilbo");
    });
  });

  it("bumps the glossary version when a term is promoted into it", () => {
    const db = seeded();
    decideTerms(db, "p1", [{ id: "t1", approval: "approved" }]);

    expect(promoteToGlossary(db, "t1", "g1").version).toBe(2);
    expect(db.prepare("SELECT count(*) AS n FROM glossary_term WHERE glossary_id='g1'")
      .get()).toMatchObject({ n: 1 });
  });

  // Production break: `prefer` was added to `term` and not to `glossary_term`,
  // so promoting the commonest kind of rule hits a CHECK constraint.
  it("promotes a preferred rendering, which is most of what a real glossary holds", () => {
    const db = seeded();
    decideTerms(db, "p1", [{ id: "t3", approval: "approved" }]);
    promoteToGlossary(db, "t3", "g1");

    expect(db.prepare("SELECT rule, target FROM glossary_term WHERE glossary_id='g1'").get())
      .toMatchObject({ rule: "prefer", target: "hobbit" });
  });

  it("promoting the same term twice updates it without bumping twice", () => {
    const db = seeded();
    decideTerms(db, "p1", [{ id: "t2", approval: "approved", target: "nanerottolo" }]);
    promoteToGlossary(db, "t2", "g1");
    const second = promoteToGlossary(db, "t2", "g1");

    expect(second.version).toBe(3);
    expect(db.prepare("SELECT count(*) AS n FROM glossary_term WHERE glossary_id='g1'")
      .get()).toMatchObject({ n: 1 });
  });

  it("refuses to promote a term nobody approved", () => {
    const db = seeded();
    expect(() => promoteToGlossary(db, "t2", "g1")).toThrow(/NOT_APPROVED/);
  });

  it("refuses a glossary that is not there, without touching the term", () => {
    const db = seeded();
    decideTerms(db, "p1", [{ id: "t1", approval: "approved" }]);

    expect(() => promoteToGlossary(db, "t1", "ghost")).toThrow(/GLOSSARY_UNKNOWN/);
  });
});
