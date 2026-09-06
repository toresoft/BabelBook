import { describe, expect, it } from "vitest";
import { disagreeing } from "../translate/reconcile.ts";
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
