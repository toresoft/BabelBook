import { describe, expect, it } from "vitest";
import { countPhrases, examplesFor } from "../analyze/frequency.ts";
import type { TranslationUnit } from "../epub/index.ts";

let at = 0;
function unit(source: string, state: TranslationUnit["state"] = "translate"): TranslationUnit {
  at++;
  return {
    id: `c1.xhtml#${at}`, kind: "block", doc: "c1.xhtml", ordinal: at,
    range: [0, source.length], source, raw: source, state,
  };
}

describe("countPhrases", () => {
  it("counts a word every time the book says it, not once per unit", () => {
    const counted = countPhrases([unit("The elk crossed. The elk stopped."), unit("An elk.")]);
    expect(counted.find((phrase) => phrase.source === "elk")).toMatchObject({
      occurrences: 3, units: 2,
    });
  });

  it("counts phrases of more than one word, which is where the domain hides", () => {
    const units = Array.from({ length: 4 }, () => unit("Past the rabbit brush and on."));
    expect(countPhrases(units).map((phrase) => phrase.source)).toContain("rabbit brush");
  });

  it("keeps the form the book writes, so a rule has something to match", () => {
    const units = [unit("Bangley waved."), unit("Bangley again."), unit("bangley once.")];
    const bangley = countPhrases(units).find((phrase) => phrase.source.toLowerCase() === "bangley")!;
    expect(bangley.occurrences).toBe(3);
    expect(bangley.source).toBe("Bangley");
  });

  it("only joins words a single space apart: a phrase nobody can find is no phrase", () => {
    const units = Array.from({ length: 3 }, () => unit("the creek, the water"));
    expect(countPhrases(units).map((phrase) => phrase.source)).not.toContain("creek the");
  });

  /**
   * The same reasoning `observed.ts` states for its own floor: a term the book
   * says once has no second place to disagree with itself.
   */
  it("ignores what the book says only once", () => {
    expect(countPhrases([unit("A solitary wapiti.")]).map((p) => p.source)).not.toContain("wapiti");
  });

  it("reads the work, not the markup around it", () => {
    const units = [unit("The elk.", "code"), unit("The elk.", "code"), unit("The elk.")];
    expect(countPhrases(units).find((phrase) => phrase.source === "elk")).toBeUndefined();
  });

  /**
   * Production break: the count handed the model `the Beast`, `the runway`,
   * `and Jasper` and `The Dog`, and the phase minted `must` rules for all four
   * — instructions pushed into every chunk that contains that grammar.
   */
  it("drops a phrase the book's commonest words glue together", () => {
    const units = Array.from({ length: 6 }, () => unit("Not the Beast, the Beast again"));
    const counted = countPhrases(units, { commonWords: 1 }).map((phrase) => phrase.source);

    expect(counted).not.toContain("the Beast");
    expect(counted).toContain("Beast");
  });

  /**
   * The mistake the filter above is one word away from. A novel about a man
   * fishing a creek says `creek` more than almost anything it says, so a book
   * judged by its own frequency list loses its most important term first.
   */
  it("never strikes out a single word, however often the book says it", () => {
    const units = Array.from({ length: 6 }, () => unit("creek creek creek and elk over there"));
    expect(countPhrases(units, { commonWords: 1 }).map((p) => p.source)).toContain("creek");
  });

  it("keeps a phrase built of words the book does not lean on", () => {
    const units = Array.from({ length: 4 }, () => unit("the the the rabbit brush the one two three"));
    expect(countPhrases(units, { commonWords: 1 }).map((p) => p.source)).toContain("rabbit brush");
  });

  it("cuts the list at the budget, keeping what the book repeats most", () => {
    const units = [
      ...Array.from({ length: 9 }, () => unit("elk")),
      ...Array.from({ length: 3 }, () => unit("sled")),
    ];
    const counted = countPhrases(units, { limit: 1 });
    expect(counted.map((phrase) => phrase.source)).toEqual(["elk"]);
  });

  it("orders by how much of the book a term holds together", () => {
    const units = [
      ...Array.from({ length: 9 }, () => unit("elk")),
      ...Array.from({ length: 3 }, () => unit("sled")),
    ];
    const counted = countPhrases(units).map((phrase) => phrase.source);
    expect(counted.indexOf("elk")).toBeLessThan(counted.indexOf("sled"));
  });
});

describe("examplesFor", () => {
  it("gives back the units the term actually occurs in", () => {
    const units = [unit("The elk stood."), unit("Nothing here."), unit("An elk again.")];
    expect(examplesFor("elk", units)).toEqual(["The elk stood.", "An elk again."]);
  });

  it("gives fewer than three when the book has fewer", () => {
    expect(examplesFor("elk", [unit("One elk.")])).toHaveLength(1);
  });

  it("never more than three, however often the term occurs", () => {
    const units = Array.from({ length: 40 }, (_, i) => unit(`Elk number ${i}.`));
    expect(examplesFor("Elk", units)).toHaveLength(3);
  });

  /**
   * The property `sample.ts` names: three passages from the same scene say the
   * same thing three times. A term is judged on how the book uses it, and a
   * book uses a word differently in its first chapter and its last.
   */
  it("takes them from parts of the book that are far apart", () => {
    const units = Array.from({ length: 60 }, (_, i) => unit(`Elk at ${i}.`));
    const picked = examplesFor("Elk", units);

    const positions = picked.map((text) => Number(/Elk at (\d+)/.exec(text)![1]));
    expect(positions[1]! - positions[0]!).toBeGreaterThan(10);
    expect(positions[2]! - positions[1]!).toBeGreaterThan(10);
  });

  it("shows the word, not the letters inside another one", () => {
    const units = [unit("The whelk."), unit("Elk ran."), unit("Two elks.")];
    expect(examplesFor("elk", units)).toEqual(["Elk ran.", "Two elks."]);
  });

  it("reads the work, not the code around it", () => {
    const units = [unit("The elk.", "code"), unit("An elk.")];
    expect(examplesFor("elk", units)).toEqual(["An elk."]);
  });
});
