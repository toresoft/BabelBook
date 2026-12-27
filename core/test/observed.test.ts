import { describe, expect, it } from "vitest";
import {
  observe, observedForChunk, occurrences,
  OBSERVED_MAX_TERMS, type ObservedTerm,
} from "../translate/observed.ts";
import type { TranslationUnit } from "../epub/index.ts";

const unit = (n: number, source: string): TranslationUnit => ({
  id: `c1.xhtml#${n}`, kind: "block", doc: "c1.xhtml", ordinal: n,
  range: [n, n + source.length], source, raw: source, state: "translate",
});

const seen = (source: string, target: string, occurrences: number): ObservedTerm =>
  ({ source, target, unitId: "c1.xhtml#1", occurrences });

describe("occurrences", () => {
  it("counts a term across every work unit", () => {
    const units = [unit(1, "The Shire is green."), unit(2, "Back to the Shire.")];
    expect(occurrences(units, "Shire")).toBe(2);
  });

  it("does not count the letters of another word", () => {
    expect(occurrences([unit(1, "Art and the artists"), unit(2, "Artful Art")], "Art")).toBe(2);
  });

  it("ignores units that are not work", () => {
    const code = { ...unit(2, "Shire"), state: "code" as const };
    expect(occurrences([unit(1, "Shire"), code], "Shire")).toBe(1);
  });
});

describe("observe", () => {
  const units = [unit(1, "The Shire is green."), unit(2, "Back to the Shire.")];
  const base = {
    unit: units[0], translation: "La Contea è verde.",
    targetLanguage: "it", units,
  };

  it("accepts a rendering that is present on both sides", () => {
    expect(observe({ ...base, declaration: { source: "Shire", target: "Contea" } }))
      .toEqual({ source: "Shire", target: "Contea", unitId: "c1.xhtml#1", occurrences: 2 });
  });

  it("refuses a rendering that is not in the translation", () => {
    expect(observe({ ...base, declaration: { source: "Shire", target: "Terra di Mezzo" } }))
      .toBeNull();
  });

  it("refuses a source the unit does not contain", () => {
    expect(observe({ ...base, declaration: { source: "Mordor", target: "Contea" } }))
      .toBeNull();
  });

  it("refuses a source that is only part of a word of the unit", () => {
    expect(observe({ ...base, declaration: { source: "hire", target: "Contea" } }))
      .toBeNull();
  });

  it("accepts a rendering the sentence begins with", () => {
    const sentence = [unit(1, "rabbit brush grows"), unit(2, "more rabbit brush")];
    expect(observe({
      unit: sentence[0]!, units: sentence, targetLanguage: "it", translation: "Artemisia ovunque",
      declaration: { source: "rabbit brush", target: "artemisia" },
    })).toMatchObject({ occurrences: 2 });
  });

  it("refuses a rendering written in a script the target language is not", () => {
    expect(observe({
      ...base, translation: "夏尔是绿色的。",
      declaration: { source: "Shire", target: "夏尔" },
    })).toBeNull();
  });

  it("refuses a term the book contains only once", () => {
    const once = [unit(1, "The Shire is green.")];
    expect(observe({
      ...base, units: once, unit: once[0],
      declaration: { source: "Shire", target: "Contea" },
    })).toBeNull();
  });
});

describe("observedForChunk", () => {
  const chunk = [unit(1, "Shire, Bree, Gondor, Rohan, Moria, Arnor, Lorien.")];

  it("keeps only the terms the chunk contains", () => {
    const terms = observedForChunk(
      [seen("Shire", "Contea", 9), seen("Mordor", "Mordor", 4)], chunk,
    );
    expect(terms.map((term) => term.source)).toEqual(["Shire"]);
  });

  it("leaves out a term the chunk only spells inside another word", () => {
    expect(observedForChunk([seen("Art", "Arturo", 9)], [unit(1, "The artists, Artful all")])).toEqual([]);
  });

  it("renders an observed term as a weak preference with no note", () => {
    expect(observedForChunk([seen("Shire", "Contea", 9)], chunk)).toEqual([
      { source: "Shire", target: "Contea", rule: "prefer", origin: "observed" },
    ]);
  });

  it("orders by occurrences in the book, descending", () => {
    const terms = observedForChunk(
      [seen("Bree", "Brea", 3), seen("Shire", "Contea", 40)], chunk,
    );
    expect(terms.map((term) => term.source)).toEqual(["Shire", "Bree"]);
  });

  it("never sends more than the cap, keeping the most frequent", () => {
    const many = ["Shire", "Bree", "Gondor", "Rohan", "Moria", "Arnor", "Lorien"]
      .map((source, at) => seen(source, `${source}-it`, 100 - at));
    const terms = observedForChunk(many, chunk);
    expect(terms).toHaveLength(OBSERVED_MAX_TERMS);
    expect(terms[0].source).toBe("Shire");
  });

  it("stops at the character budget before the term cap", () => {
    const verbose = ["Shire", "Bree", "Gondor"].map((source, at) =>
      seen(source, "x".repeat(180), 100 - at));
    expect(observedForChunk(verbose, chunk).length).toBeLessThan(3);
  });

  /**
   * A chunk being redone is made of paragraphs that each hold a noun to put
   * right. A name must not lose its place to them, nor one of them its own.
   */
  it("counts the common nouns apart from the names", () => {
    const names = Array.from({ length: 6 }, (_, at) => seen(`Name${at}x`, `Nome${at}x`, 3));
    const nouns = Array.from({ length: 10 }, (_, at) => ({ ...seen(`noun${at}x`, `cosa${at}x`, 90), noun: true as const }));
    const chunk = [unit(1, [...names, ...nouns].map((term) => term.source).join(" "))];

    const sources = observedForChunk([...nouns, ...names], chunk).map((term) => term.source);
    expect(sources).toHaveLength(16);
    expect(sources).toEqual(expect.arrayContaining([...names, ...nouns].map((term) => term.source)));
  });
});
