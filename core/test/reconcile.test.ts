import { describe, expect, it } from "vitest";
import { consistencyOf, disagreeing } from "../translate/reconcile.ts";
import type { ObservedTerm } from "../translate/observed.ts";
import type { TranslationUnit } from "../epub/index.ts";

const unit = (n: number, source: string): TranslationUnit => ({
  id: `c1.xhtml#${n}`, kind: "block", doc: "c1.xhtml", ordinal: n,
  range: [n, n + source.length], source, raw: source, state: "translate",
});

const seen = (source: string, target: string): ObservedTerm =>
  ({ source, target, unitId: "c1.xhtml#9", occurrences: 12 });

describe("disagreeing", () => {
  it("names a unit whose translation used another rendering", () => {
    expect(disagreeing({
      observed: [seen("Shire", "Contea")],
      units: [unit(1, "The Shire is green.")],
      written: new Map([["c1.xhtml#1", "La Terra è verde."]]),
    })).toEqual([{ unitId: "c1.xhtml#1", source: "Shire", expected: "Contea" }]);
  });

  it("leaves a unit that already agrees", () => {
    expect(disagreeing({
      observed: [seen("Shire", "Contea")],
      units: [unit(1, "The Shire is green.")],
      written: new Map([["c1.xhtml#1", "La Contea è verde."]]),
    })).toEqual([]);
  });

  /**
   * The paragraphs a common noun undoes are the ones counted when it was
   * decided. Everywhere else the word may have been left out, turned into a
   * pronoun, or put another way, and none of that is a disagreement.
   */
  it("leaves the common nouns to whoever counted them", () => {
    expect(disagreeing({
      observed: [{ ...seen("scope", "mirino"), noun: true }],
      units: [unit(1, "He lowered the scope.")],
      written: new Map([["c1.xhtml#1", "Lo abbassò."]]),
    })).toEqual([]);
  });

  /** A unit named here is retranslated, and paid for: a capital is not a reason. */
  it("leaves a unit whose rendering only opens the sentence", () => {
    expect(disagreeing({
      observed: [seen("rabbit brush", "falsa artemisia")],
      units: [unit(1, "Rabbit brush everywhere.")],
      written: new Map([["c1.xhtml#1", "Falsa artemisia ovunque."]]),
    })).toEqual([]);
  });

  it("ignores a unit where the term is only part of another word", () => {
    expect(disagreeing({
      observed: [seen("Art", "Arturo")],
      units: [unit(1, "Artists came."), unit(2, "Then Art left.")],
      written: new Map([["c1.xhtml#1", "Vennero artisti."], ["c1.xhtml#2", "Poi Art uscì."]]),
    }).map((one) => one.unitId)).toEqual(["c1.xhtml#2"]);
  });

  it("counts the book's agreement over the same units", () => {
    expect(consistencyOf([seen("Art", "Arturo")], [
      { source: "Artists came.", text: "Vennero artisti." },
      { source: "Then Art left.", text: "Poi ARTURO uscì." },
    ])).toEqual({ checked: 1, agreed: 1 });
  });

  it("ignores a unit whose source does not carry the term", () => {
    expect(disagreeing({
      observed: [seen("Shire", "Contea")],
      units: [unit(1, "Mordor is dark.")],
      written: new Map([["c1.xhtml#1", "Mordor è buia."]]),
    })).toEqual([]);
  });

  it("ignores a unit that was never written", () => {
    expect(disagreeing({
      observed: [seen("Shire", "Contea")],
      units: [unit(1, "The Shire is green.")],
      written: new Map(),
    })).toEqual([]);
  });

  it("names a unit once even when two terms disagree in it", () => {
    const found = disagreeing({
      observed: [seen("Shire", "Contea"), seen("Bree", "Brea")],
      units: [unit(1, "From the Shire to Bree.")],
      written: new Map([["c1.xhtml#1", "Dalla Terra a Bree-la."]]),
    });
    expect(found.map((one) => one.unitId)).toEqual(["c1.xhtml#1"]);
  });
});
