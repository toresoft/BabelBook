import { describe, expect, it } from "vitest";
import { validate } from "../translate/validate.ts";
import type { TranslationUnit } from "../epub/index.ts";

const unit = (n: number, source: string): TranslationUnit => ({
  id: `c1.xhtml#${n}`, kind: "block", doc: "c1.xhtml", ordinal: n,
  range: [n, n + source.length], source, raw: source, state: "translate",
  ...(source.includes("<0>") || source.includes("<0/>")
    ? { placeholders: [{ index: 0, open: "<em>", close: "</em>", opaque: false }] }
    : {}),
});

const two = [unit(1, "One"), unit(2, "Two")];
const codes = (result: ReturnType<typeof validate>) => result.rejections.map((r) => r.code).sort();

describe("validate", () => {
  /**
   * Production break: 645 units of 1686 came back in Chinese, kept every
   * marker, every count and every placeholder, passed all five levels, and
   * were composed into a book that declared itself complete.
   */
  it("level 6: rejects a unit answered in a script the target is not written in", () => {
    const result = validate(
      "UNITS 2\n[u:c1.xhtml#1]\n步骤4：遵守AI与数据隐私法规\n[u:c1.xhtml#2]\nDue unità intere\nEND",
      [unit(1, "Step 4: Complying with AI & Data Privacy Regulations"), unit(2, "Two whole units")],
      "stop", "it", "text",
    );

    expect(result.rejections.map((r) => [r.unitId, r.code]))
      .toEqual([["c1.xhtml#1", "wrong-script"]]);
    expect(result.rejections[0].detail).toContain("Han");
    // The unit that was right is kept: a retry pays only for the one that was not.
    expect(result.accepted.get("c1.xhtml#2")).toBe("Due unità intere");
  });

  it("level 6: keeps a script the source unit itself carried", () => {
    const result = validate(
      "UNITS 1\n[u:c1.xhtml#1]\nIl cartello diceva 这是出口 e nient'altro\nEND",
      [unit(1, "The sign read 这是出口 and nothing else")], "stop", "it", "text",
    );

    expect(result.rejections).toEqual([]);
  });

  /** What a sentence is, and what may come back as it was, is `leftover.test.ts`'s business. */
  it("level 7: rejects a sentence handed back as it was, and keeps a name", () => {
    const result = validate(
      "UNITS 2\n[u:c1.xhtml#1]\nI smiled at him.\n[u:c1.xhtml#2]\nGrand Junction\nEND",
      [unit(1, "I smiled at him."), unit(2, "Grand Junction")], "stop", "it", "text", "en",
    );

    expect(result.rejections).toEqual([{
      unitId: "c1.xhtml#1", code: "untranslated",
      detail: "came back in English, word for word: write it in Italian",
    }]);
    expect([...result.accepted.keys()]).toEqual(["c1.xhtml#2"]);
  });

  /** The unit is already suspected of being code, and code is right to come back unchanged. */
  it("level 7: takes back a suspected line of code as it was", () => {
    const suspected = { ...unit(1, "window.require is not a function"), state: "maybe-code" as const };
    const result = validate(
      `UNITS 1\n[u:c1.xhtml#1]\n${suspected.source}\nEND`, [suspected], "stop", "it", "text", "en",
    );
    expect(result.rejections).toEqual([]);
  });

  /**
   * The answer level 4 was written against and could not see: every id is
   * right, and every text belongs to the paragraph after it.
   */
  it("level 8: rejects texts that landed on the paragraph beside their own", () => {
    const units = [
      unit(1, "Backup Systems That Actually Work"),
      unit(2, "A modern backup system should be automatic, comprehensive, versioned and tested."),
      unit(3, "Keep three copies of everything you would be sorry to lose."),
    ];
    const answer = "UNITS 3\n"
      + "[u:c1.xhtml#1]\nUn sistema di backup moderno dovrebbe essere automatico, completo, versionato e verificato.\n"
      + "[u:c1.xhtml#2]\nUn sistema di backup moderno dovrebbe essere automatico, completo, versionato e provato.\n"
      + "[u:c1.xhtml#3]\nTieni tre copie di tutto quello che ti dispiacerebbe perdere.\nEND";
    const result = validate(answer, units, "stop", "it", "text", "en");

    expect(result.rejections.map(({ unitId, code }) => [unitId, code]))
      .toEqual([["c1.xhtml#1", "misplaced"], ["c1.xhtml#2", "misplaced"]]);
    expect([...result.accepted.keys()]).toEqual(["c1.xhtml#3"]);
    // Kept aside: what is doubted is not known to be wrong.
    expect(result.doubtful.get("c1.xhtml#2")).toContain("provato");
  });

  const told = [unit(1, "He nodded."), unit(2, "She smiled."), unit(3, "I took the gun."), unit(4, "Yeah.")];
  const REMOTO = "UNITS 4\n[u:c1.xhtml#1]\nAnnuì.\n[u:c1.xhtml#2]\nSorrise.\n"
    + "[u:c1.xhtml#3]\nTirai fuori il fucile.\n[u:c1.xhtml#4]\nGià.\nEND";

  it("level 9: doubts what is told in the other past than the book's", () => {
    const result = validate(REMOTO, told, "stop", "it", "text", "en", { past: "prossimo" });

    expect(result.rejections.map(({ unitId, code }) => [unitId, code])).toEqual([
      ["c1.xhtml#1", "wrong-tense"], ["c1.xhtml#2", "wrong-tense"], ["c1.xhtml#3", "wrong-tense"],
    ]);
    // It has to name both, or the next answer does not know which way to go.
    expect(result.rejections[0]!.detail).toContain("passato remoto");
    expect(result.rejections[0]!.detail).toContain("passato prossimo");
    expect([...result.accepted.keys()]).toEqual(["c1.xhtml#4"]);
    expect(result.doubtful.get("c1.xhtml#3")).toBe("Tirai fuori il fucile.");
  });

  it("level 9: has nothing to say of a book that settled no tense, or that one", () => {
    expect(validate(REMOTO, told, "stop", "it", "text", "en").rejections).toEqual([]);
    expect(validate(REMOTO, told, "stop", "it", "text", "en", { past: "remoto" }).rejections).toEqual([]);
  });

  it("accepts a well formed answer", () => {
    const result = validate("UNITS 2\n[u:c1.xhtml#1]\nUno\n[u:c1.xhtml#2]\nDue\nEND", two, "stop", "it", "text");

    expect(result.rejections).toEqual([]);
    expect(result.accepted.get("c1.xhtml#2")).toBe("Due");
  });

  it("level 1: rejects an answer with no structure at all", () => {
    const result = validate("Certo, ecco la traduzione: Uno e Due", two, "stop", "it", "text");

    expect(result.rejections[0].code).toBe("no-structure");
    expect(result.accepted.size).toBe(0);
  });

  it("level 2: rejects when the declared count does not match what arrived", () => {
    const result = validate("UNITS 2\n[u:c1.xhtml#1]\nUno\nEND", two, "stop", "it", "text");
    expect(codes(result)).toContain("count-mismatch");
  });

  it("level 3: rejects an empty translation and a marker left in the text", () => {
    const result = validate(
      "UNITS 2\n[u:c1.xhtml#1]\n\n[u:c1.xhtml#2]\nDue [u:c1.xhtml#3]\nEND", two, "stop", "it", "text");
    expect(codes(result)).toEqual(["empty-text", "marker-residue"]);
  });

  it("level 4: keeps the good units and rejects only the unknown id", () => {
    const result = validate(
      "UNITS 3\n[u:c1.xhtml#1]\nUno\n[u:c1.xhtml#2]\nDue\n[u:c9.xhtml#9]\nNove\nEND", two, "stop", "it", "text");

    expect(result.accepted.size).toBe(2);
    expect(codes(result)).toContain("unknown-id");
  });

  it("level 4: reports a unit that never came back", () => {
    const result = validate("UNITS 1\n[u:c1.xhtml#1]\nUno\nEND", two, "stop", "it", "text");
    const missing = result.rejections.find((r) => r.code === "missing-id");

    expect(missing?.unitId).toBe("c1.xhtml#2");
    expect(result.accepted.get("c1.xhtml#1")).toBe("Uno");
  });

  it("level 4: rejects a unit answered twice, rather than picking one", () => {
    const result = validate(
      "UNITS 2\n[u:c1.xhtml#1]\nUno\n[u:c1.xhtml#1]\nUno bis\nEND", [unit(1, "One")], "stop", "it", "text");

    expect(codes(result)).toContain("duplicate-id");
    expect(result.accepted.has("c1.xhtml#1")).toBe(false);
  });

  it("level 5: rejects a translation that dropped a placeholder", () => {
    const result = validate(
      "UNITS 1\n[u:c1.xhtml#1]\nUna affermazione audace\nEND",
      [unit(1, "A <0>bold</0> claim")], "stop", "it", "text");

    expect(result.rejections[0].code).toBe("placeholder-mismatch");
  });

  it("level 5: rejects a placeholder the source never had", () => {
    const result = validate(
      "UNITS 1\n[u:c1.xhtml#1]\nUna <0>audace</0> <1>affermazione</1>\nEND",
      [unit(1, "A <0>bold</0> claim")], "stop", "it", "text");
    expect(codes(result)).toContain("placeholder-mismatch");
  });

  it("level 5: rejects an unbalanced placeholder", () => {
    const result = validate(
      "UNITS 1\n[u:c1.xhtml#1]\nUna <0>audace claim\nEND",
      [unit(1, "A <0>bold</0> claim")], "stop", "it", "text");
    expect(codes(result)).toContain("placeholder-mismatch");
  });

  it("level 5: accepts a placeholder moved to where the target language wants it", () => {
    const result = validate(
      "UNITS 1\n[u:c1.xhtml#1]\nUn'affermazione <0>audace</0>\nEND",
      [unit(1, "A <0>bold</0> claim")], "stop", "it", "text");
    expect(result.rejections).toEqual([]);
  });

  it("marks truncation separately, because it is the only reason to split a chunk", () => {
    const result = validate("UNITS 2\n[u:c1.xhtml#1]\nUno\n[u:c1.xhtml#2]\nDu", two, "length", "it", "text");

    expect(result.truncated).toBe(true);
    expect(result.accepted.get("c1.xhtml#1")).toBe("Uno");
  });

  /** It was being written when the budget ran out: half of it is not a translation. */
  it("does not take the unit the answer stopped in the middle of", () => {
    const cut = validate("UNITS 2\n[u:c1.xhtml#1]\nUno\n[u:c1.xhtml#2]\nDu", two, "length", "it", "text");
    expect(cut.accepted.has("c1.xhtml#2")).toBe(false);
    expect(cut.rejections).toEqual([expect.objectContaining({ unitId: "c1.xhtml#2", code: "cut-short" })]);

    // The terminator is there: whatever ran out afterwards was not the translation.
    const whole = validate("UNITS 2\n[u:c1.xhtml#1]\nUno\n[u:c1.xhtml#2]\nDue\nEND\nI hope", two, "length", "it", "text");
    expect(whole.accepted.get("c1.xhtml#2")).toBe("Due");
  });

  it("does not call an answer truncated when it finished and terminated", () => {
    const result = validate("UNITS 2\n[u:c1.xhtml#1]\nUno\n[u:c1.xhtml#2]\nDue\nEND", two, "stop", "it", "text");
    expect(result.truncated).toBe(false);
  });

  it("every rejection names the unit it is about, when there is one", () => {
    const result = validate(
      "UNITS 2\n[u:c1.xhtml#1]\n\n[u:c1.xhtml#2]\nDue\nEND", two, "stop", "it", "text");
    expect(result.rejections.find((r) => r.code === "empty-text")?.unitId).toBe("c1.xhtml#1");
  });
});
