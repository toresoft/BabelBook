import { describe, expect, it } from "vitest";
import { decideStyle } from "../translate/style.ts";
import { styleChoices, styleLabels, styleLines, undecided, type BookStyle } from "../translate/style-choices.ts";
import { FakeBackend } from "./fake/backend.ts";
import type { TranslationUnit } from "../epub/index.ts";

const units: TranslationUnit[] = Array.from({ length: 60 }, (_, i) => ({
  id: `c1.xhtml#${i + 1}`, kind: "block", doc: "c1.xhtml", ordinal: i + 1,
  range: [i * 20, i * 20 + 11], source: `Sentence ${i + 1}`, raw: `Sentence ${i + 1}`,
  state: "translate",
}));

const ask = (answer: string, over: { style?: BookStyle; targetLanguage?: string; description?: string } = {}) => {
  const backend = new FakeBackend([answer]);
  return {
    backend,
    decided: decideStyle({
      units, style: over.style ?? {}, sourceLanguage: "en", targetLanguage: over.targetLanguage ?? "it",
      ...(over.description === undefined ? {} : { description: over.description }), backend,
    }),
  };
};

const whole = "STYLE\npast: remoto\nreader: tu\ntone: asciutto, ironico, frasi brevi\nEND";

/**
 * Four translations of one novel narrated a third of their paragraphs in one
 * past tense and the rest in the other, and a manual said "tu" on a hundred
 * and fifty pages and "voi" on twenty-eight: every chunk had decided alone.
 */
describe("the style of a book", () => {
  it("is asked about once, over passages taken far apart", async () => {
    const { backend, decided } = ask(whole);

    expect(await decided).toEqual({ past: "remoto", reader: "tu", tone: "asciutto, ironico, frasi brevi" });
    expect(backend.prompts).toHaveLength(1);
    for (const sentence of ["Sentence 11", "Sentence 31", "Sentence 51"]) {
      expect(backend.prompts[0]).toContain(sentence);
    }
    expect(backend.prompts[0]).toContain("Italian");
  });

  it("is decided knowing what the reader said about the book", async () => {
    const { backend, decided } = ask(whole, { description: "A pilot's diary." });
    await decided;
    expect(backend.prompts[0]).toContain("A pilot's diary.");
  });

  /** An answer, and not a missing one: it must not be asked for at every start. */
  it("may be that there is nothing to say about one of them", async () => {
    expect(await ask("STYLE\npast: none\nreader: None.\ntone: none\nEND").decided)
      .toEqual({ past: "", reader: "", tone: "" });
  });

  it("asks only about what nobody has settled, and leaves the rest alone", async () => {
    const { backend, decided } = ask("STYLE\npast: prossimo\nreader: tu\ntone: secco\nEND", { style: { reader: "voi" } });

    expect(await decided).toEqual({ reader: "voi", past: "prossimo", tone: "secco" });
    expect(backend.prompts[0]).not.toMatch(/^reader:/m);
  });

  it("asks nothing when it is all settled, or when there is nothing to read", async () => {
    const backend = new FakeBackend([]);
    const style = { past: "", reader: "tu", tone: "" };
    const common = { sourceLanguage: "en", targetLanguage: "it", backend };
    expect(await decideStyle({ ...common, units, style })).toEqual(style);
    expect(await decideStyle({ ...common, units: [], style: {} })).toEqual({});
  });

  /** A choice it was not offered would go into every request of the book. */
  it("takes from an answer what it can read, and leaves the rest undecided", async () => {
    expect(await ask("STYLE\npast: \"Remoto\"\nreader: loro\ntone: caldo\nEND").decided)
      .toEqual({ past: "remoto", tone: "caldo" });
    expect(await ask("I think this book should be warm.").decided).toEqual({});
    expect(await ask(`STYLE\ntone: ${"x".repeat(400)}\nEND`).decided).toEqual({});
  });

  it("has no question about a tense where the language offers no choice", async () => {
    const { backend, decided } = ask("STYLE\ntone: calm\nEND", { targetLanguage: "sv" });
    expect(await decided).toEqual({ tone: "calm" });
    expect(backend.prompts[0]).not.toMatch(/^(past|reader):/m);
    expect(undecided({}, "sv")).toEqual(["tone"]);
  });
});

describe("the choices a language offers", () => {
  it("are named in that language, and the same for its variants", () => {
    expect(styleChoices("it").past.map((choice) => choice.value)).toEqual(["remoto", "prossimo"]);
    expect(styleChoices("it").reader.map((choice) => choice.value)).toEqual(["tu", "voi", "lei"]);
    expect(styleChoices("fr-CA").reader.map((choice) => choice.label)).toEqual(["tu", "vous"]);
    expect(styleChoices("zh")).toEqual({ past: [], reader: [] });
  });
});

describe("what a reader is shown of it", () => {
  it("is the settled things by their names, and none of the open or empty ones", () => {
    expect(styleLabels({ past: "remoto", reader: "lei", tone: "asciutto" }, "it"))
      .toEqual(["passato remoto", "Lei", "asciutto"]);
    expect(styleLabels({ past: "", tone: "" }, "it")).toEqual([]);
    expect(styleLabels({ past: "remoto" }, "fr")).toEqual([]);
  });
});

describe("what a translator is told of it", () => {
  it("is one instruction for each thing settled, and a word about what they do not cover", () => {
    const told = styleLines({ past: "remoto", reader: "tu", tone: "asciutto" }, "it").join("\n");

    expect(told).toContain("passato remoto");
    expect(told).toContain("\"tu\"");
    expect(told).toContain("asciutto");
    // Two people talking on the page are not the author talking to the reader.
    expect(told).toContain("dialogue");
    expect(told).toContain("characters");
  });

  it("is nothing at all when nothing was settled", () => {
    expect(styleLines({}, "it")).toEqual([]);
    expect(styleLines({ past: "", reader: "", tone: " " }, "it")).toEqual([]);
    expect(styleLines(undefined, "it")).toEqual([]);
  });

  /** The book changed language since: an Italian tense means nothing in French. */
  it("leaves out what the language it is going into does not have", () => {
    expect(styleLines({ past: "remoto", reader: "voi" }, "fr")).toEqual([]);
  });
});
