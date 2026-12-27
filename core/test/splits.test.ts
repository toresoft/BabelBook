import { describe, expect, it } from "vitest";
import type { LogRecord } from "../ports.ts";
import { astray, settleSplits, splitRenderings, type Split, type WrittenUnit } from "../translate/splits.ts";
import { FakeBackend } from "./fake/backend.ts";

/**
 * A book small enough to read and large enough to count: each noun has its
 * company, so that what goes with it by chance is not taken for its rendering.
 */
const COMPANY: Array<[string, string]> = [
  ["dog", "cane"], ["river", "fiume"], ["hill", "collina"], ["boat", "barca"], ["door", "porta"],
  ["stone", "pietra"], ["horse", "cavallo"], ["field", "campo"], ["tree", "albero"], ["bridge", "ponte"],
];

const written = (id: number, source: string, text: string): WrittenUnit => ({ id: `u${id}`, source, text });

/** Sentences about the company alone, so that every word is seen without the others. */
const filler = (from: number): WrittenUnit[] => COMPANY.flatMap(([en, it], at) =>
  COMPANY.slice(at + 1, at + 4).map(([en2, it2], n) =>
    written(from + at * 3 + n, `The ${en} was near the ${en2}.`, `Il ${it} era vicino al ${it2}.`)));

function using(noun: string, renderings: string[]): WrittenUnit[] {
  return renderings.map((rendering, at) => {
    const [en, it] = COMPANY[at % COMPANY.length]!;
    return written(at + 1, `He saw the ${noun} by the ${en}.`, `Vide il ${rendering} presso il ${it}.`);
  });
}

const split = (units: WrittenUnit[], over: Partial<Parameters<typeof splitRenderings>[0]> = {}) =>
  splitRenderings({ units, sourceLanguage: "en", targetLanguage: "it", known: [], ...over });

const repeat = (word: string, times: number): string[] => Array.from({ length: times }, () => word);

/**
 * Production break: the names of a novel agreed with each other and its things
 * did not. One rifle had a `mirino` in twelve paragraphs and a `cannocchiale`
 * in eight; a manual called a workflow `workflow` three hundred times and
 * `flusso` a hundred and eighty-five.
 */
describe("a common noun rendered in two ways", () => {
  it("is found, with the paragraphs each rendering is in", () => {
    const units = [...using("scope", [...repeat("mirino", 6), ...repeat("cannocchiale", 4)]), ...filler(100)];

    expect(split(units)).toEqual([{
      source: "scope",
      renderings: [
        { target: "mirino", units: ["u1", "u2", "u3", "u4", "u5", "u6"] },
        { target: "cannocchiale", units: ["u7", "u8", "u9", "u10"] },
      ],
    }]);
  });

  it("is not one that only changed its number", () => {
    const units = [...using("scope", [...repeat("mirino", 6), ...repeat("mirini", 4)]), ...filler(100)];
    units[6]!.source = "He saw the scopes by the horse.";
    expect(split(units)).toEqual([]);
  });

  it("is not one rendered the same way everywhere, whatever stands beside it", () => {
    expect(split([...using("scope", repeat("mirino", 10)), ...filler(100)])).toEqual([]);
  });

  it("is not looked for where somebody has already decided", () => {
    const units = [...using("scope", [...repeat("mirino", 6), ...repeat("cannocchiale", 4)]), ...filler(100)];
    expect(split(units, { known: ["Scope"] })).toEqual([]);
  });

  /** A slip is not a split, and a word used three times is not worth a question. */
  it("is not one that happened once, or in a word the book hardly uses", () => {
    expect(split([...using("scope", [...repeat("mirino", 9), "cannocchiale"]), ...filler(100)])).toEqual([]);
    expect(split([...using("scope", ["mirino", "mirino", "cannocchiale"]), ...filler(100)])).toEqual([]);
  });

  it("is not looked for between languages whose articles we do not know", () => {
    const units = [...using("scope", [...repeat("mirino", 6), ...repeat("cannocchiale", 4)]), ...filler(100)];
    expect(split(units, { targetLanguage: "ja" })).toEqual([]);
    expect(split(units, { sourceLanguage: "fi" })).toEqual([]);
  });

  /** A text left half in English makes its articles look like the rendering of everything. */
  it("does not take a word of the source language for a rendering", () => {
    const units = [...using("scope", [...repeat("mirino", 6), ...repeat("the", 4)]), ...filler(100)];
    expect(split(units)).toEqual([]);
  });

  it("does not take a name for a noun", () => {
    const units = [...using("Scope", [...repeat("mirino", 6), ...repeat("cannocchiale", 4)]), ...filler(100)];
    expect(split(units)).toEqual([]);
  });
});

describe("what is asked about them", () => {
  const scope: Split = {
    source: "scope",
    renderings: [{ target: "mirino", units: ["u1", "u2"] }, { target: "cannocchiali", units: ["u3"] }],
  };
  const bank: Split = {
    source: "bank",
    renderings: [{ target: "riva", units: ["u4", "u5"] }, { target: "banca", units: ["u6"] }],
  };
  const sources = new Map([
    ["u1", "He put the scope to his eye."], ["u3", "Through the scope he saw an elk."],
    ["u4", "The bank was muddy."], ["u6", "The bank was closed on Sundays."],
  ]);
  const settle = (answer: string, splits = [scope, bank]) => {
    const backend = new FakeBackend([answer]);
    return { backend, settled: settleSplits({ splits, sources, sourceLanguage: "en", targetLanguage: "it", backend }) };
  };

  it("is one question, with a place where each rendering was used", async () => {
    const { backend, settled } = settle("SPLITS 2\n[scope] one=mirino\n[bank] differ\nEND");

    expect(await settled).toEqual(new Map([["scope", "mirino"]]));
    expect(backend.prompts).toHaveLength(1);
    for (const shown of ["scope", "mirino", "Through the scope he saw an elk.", "The bank was closed on Sundays."]) {
      expect(backend.prompts[0]).toContain(shown);
    }
  });

  /**
   * Production break: the examples of `tires` opened at the first line of a
   * long paragraph, and those of `rest` at the `forest`: the word that had to
   * be judged was nowhere in what was shown.
   */
  it("shows the word itself, in whatever number the passage has it", async () => {
    const long = "The dead forest went on for miles and miles without a single house or a road in it, and nobody had"
      + " walked there since the last of the summers. ";
    const passages = new Map([
      ["u1", `${long}He laid the scope down.`], ["u2", `${long}Two <1>scopes</1> were broken.`],
      ["u3", `${long}The microscope was his, and so was the other scope.`],
    ]);
    const backend = new FakeBackend(["SPLITS 0\nEND"]);
    await settleSplits({
      splits: [{ ...scope, source: "scopes" }], sources: passages, sourceLanguage: "en", targetLanguage: "it", backend,
    });
    for (const shown of ["laid the scope down", "Two scopes were broken", "the other scope."]) {
      expect(backend.prompts[0]).toContain(shown);
    }
  });

  /** The dictionary form, or the whole phrase it is part of, is the same choice. */
  it("accepts the rendering in the form a translator would write it", async () => {
    expect(await settle("SPLITS 1\n[scope] one=cannocchiale\nEND").settled).toEqual(new Map([["scope", "cannocchiale"]]));
    expect(await settle("SPLITS 1\n[scope] one=mirino telescopico\nEND").settled)
      .toEqual(new Map([["scope", "mirino telescopico"]]));
  });

  /** A third rendering would redo every paragraph of the book that has the word. */
  it("takes no rendering the book does not use, and no word it was not asked about", async () => {
    expect(await settle("SPLITS 3\n[scope] one=ottica\n[elk] one=alce\n[bank] one=\nEND").settled).toEqual(new Map());
    expect(await settle("They all look fine to me.").settled).toEqual(new Map());
  });

  it("is nothing when there is nothing to ask", async () => {
    const backend = new FakeBackend([]);
    expect(await settleSplits({ splits: [], sources, sourceLanguage: "en", targetLanguage: "it", backend }))
      .toEqual(new Map());
  });

  it("takes no answer that names two of them", async () => {
    expect(await settle("SPLITS 1\n[scope] one=mirino / cannocchiale\nEND").settled).toEqual(new Map());
  });

  /** An answer cut short may have been cut in the middle of a word. */
  it("does not believe the last line of an answer that never ended", async () => {
    expect(await settle("SPLITS 2\n[bank] one=riva\n[scope] one=mirino tele").settled)
      .toEqual(new Map([["bank", "riva"]]));
  });

  /**
   * Production break: a book came out with no noun settled, and nothing said
   * whether the model had found them all right or had not been understood.
   */
  describe("what became of the answer", () => {
    const logged = async (answer: string, splits = [scope, bank]) => {
      const entries: LogRecord[] = [];
      await settleSplits({
        splits, sources, sourceLanguage: "en", targetLanguage: "it",
        backend: new FakeBackend([answer]), log: { record: (entry) => entries.push(entry) },
      });
      return entries;
    };

    it("is written down, word by word counted", async () => {
      expect(await logged("SPLITS 2\n[scope] one=mirino\n[bank] differ\nEND")).toEqual([
        expect.objectContaining({
          level: "info", code: "nouns-asked",
          detail: expect.objectContaining({ asked: 2, one: 1, differ: 1, refused: 0, unanswered: 0, finishReason: "stop" }),
        }),
      ]);
    });

    it("is not an alarm when they all rightly differ", async () => {
      const [entry] = await logged("SPLITS 2\n[scope] differ\n[bank] differ\nEND");
      expect(entry).toMatchObject({ level: "info", detail: { one: 0, differ: 2, unanswered: 0 } });
      expect(entry!.detail).not.toHaveProperty("excerpt");
    });

    it("shows how the answer began when it could not be read", async () => {
      expect(await logged("They all look fine to me.")).toEqual([expect.objectContaining({
        level: "warn", code: "nouns-asked",
        detail: expect.objectContaining({ asked: 2, unanswered: 2, excerpt: "They all look fine to me." }),
      })]);
    });

    it("tells a rendering that was refused from a word that was skipped", async () => {
      const [entry] = await logged("SPLITS 1\n[scope] one=ottica\nEND");
      expect(entry).toMatchObject({ level: "warn", detail: { one: 0, refused: 1, unanswered: 1 } });
    });
  });

  it("asks about so many and no more, the most divided first", async () => {
    const many = Array.from({ length: 200 }, (_, at): Split => ({ ...scope, source: `word${at}x` }));
    const { backend, settled } = settle("SPLITS 0\nEND", many);
    await settled;
    expect(backend.prompts[0]).toContain("word0x");
    expect(backend.prompts[0]).not.toContain("word199x");
  });
});

describe("the paragraphs a decision undoes", () => {
  const split: Split = {
    source: "scope",
    renderings: [{ target: "mirino", units: ["u1"] }, { target: "cannocchiali", units: ["u2", "u3"] }],
  };
  const texts = new Map([
    ["u1", "Portò il mirino all'occhio."], ["u2", "Dal cannocchiale vide un alce."],
    ["u3", "Il cannocchiale, cioè il mirino, era rotto."],
  ]);

  it("are those written with another rendering and without the chosen one", () => {
    expect(astray(split, "mirino", "it", texts)).toEqual(["u2"]);
    expect(astray(split, "cannocchiale", "it", texts)).toEqual(["u1"]);
  });
});
