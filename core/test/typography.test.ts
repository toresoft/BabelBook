import { describe, expect, it } from "vitest";
import { conventionOf, unify, type Convention } from "../translate/typography.ts";

const curly: Convention = { apostrophe: "’", quotes: "curly" };
const straight: Convention = { apostrophe: "'", quotes: "straight" };
const angled: Convention = { apostrophe: "’", quotes: "angled" };

/**
 * One book, one hand. Two chunks are two answers, and the second does not know
 * whether the first wrote `l'acqua` or `l’acqua`: on a real novel a book came
 * out with 706 of one and 926 of the other.
 */
describe("which marks the book uses", () => {
  it("follows the author's apostrophe, whatever most of the translation did", () => {
    expect(conventionOf([
      { source: "It’s cold.", text: "C'è freddo." }, { source: "I don’t know.", text: "Non l'ho visto." },
    ], "it").apostrophe).toBe("’");
  });

  it("follows the translation when the source has none to follow", () => {
    expect(conventionOf([
      { source: "It is cold.", text: "L’aria è fredda." }, { source: "Water.", text: "L’acqua." },
      { source: "Gold.", text: "L'oro." },
    ], "it").apostrophe).toBe("’");
  });

  it("follows the author's quotes, unless the translation settled on the angled ones", () => {
    const source = "“Yes,” he said.";
    expect(conventionOf([{ source, text: "\"Sì\", disse." }], "it").quotes).toBe("curly");
    expect(conventionOf([
      { source, text: "«Sì», disse." }, { source, text: "«No», disse." }, { source, text: "\"Forse\"." },
    ], "it").quotes).toBe("angled");
    expect(conventionOf([{ source: "\"Yes,\" he said.", text: "“Sì”, disse." }], "it").quotes)
      .toBe("straight");
  });

  /** German, Polish and French each write theirs another way: not touched is not wrong. */
  it("has no opinion about quotes in a language that writes them its own way", () => {
    for (const language of ["de", "pl", "fr", "ru", "sv"]) {
      expect(conventionOf([{ source: "“Yes”", text: "\"Ja\"" }], language).quotes, language).toBeNull();
    }
  });

  it("has no opinion about marks the book does not use", () => {
    expect(conventionOf([{ source: "Yes.", text: "Sì." }], "it")).toEqual({ apostrophe: null, quotes: null });
  });
});

/**
 * Some novels are written without quotation marks, and it is the author's
 * voice. One answer in ten puts them back: on a real one, forty-three
 * paragraphs out of two thousand spoke between « » and the rest did not.
 */
describe("a book whose author marks no speech", () => {
  const plain = Array.from({ length: 200 }, (_, at) => ({ source: `I went on, day ${at}.`, text: `Sono andato avanti, giorno ${at}.` }));
  const said = [
    { source: "I forgive you! I yelled.", text: "«Ti perdono!» ho gridato." },
    { source: "Thank you, I said.", text: "«Grazie», ho detto." },
  ];
  const bare: Convention = { apostrophe: null, quotes: null, speech: "unmarked" };

  it("is told by the source, where the translation speaks between marks", () => {
    expect(conventionOf([...plain, ...said], "it").speech).toBe("unmarked");
  });

  it("is not one where the author does mark it, with whatever mark", () => {
    for (const source of ["“Yes,” he said.", "\"Yes,\" he said.", "‘Yes,’ he said.", "'Yes,' he said.", "—Yes —he said.", "「はい」"]) {
      const marked = Array.from({ length: 10 }, () => ({ source, text: "«Sì», disse." }));
      expect(conventionOf([...plain, ...said, ...marked], "it").speech, source).toBeUndefined();
    }
  });

  /** A manual has no speech either, and there a mark around a command helps whoever reads. */
  it("is not one where the marks were put around a word", () => {
    expect(conventionOf([
      ...plain,
      { source: "A typical hello world application.", text: "Una tipica applicazione \"hello world\"." },
      { source: "Use buttons like step into, etc.", text: "Usa pulsanti come \"step into\", \"step over\", ecc." },
    ], "it").speech).toBeUndefined();
  });

  it.each([
    ["at the start", "«Ti perdono!» ho gridato.", "Ti perdono! ho gridato."],
    ["and again after it", "«Li ho raccolti prima», ha detto. «Per te».", "Li ho raccolti prima, ha detto. Per te."],
    ["after a colon", "Ha detto: «Vorrai vedere».", "Ha detto: Vorrai vedere."],
    ["with a full stop on both sides", "«Vieni.», disse. «Subito.».", "Vieni, disse. Subito."],
    ["with a question before the comma", "«Cosa?», ha chiesto.", "Cosa? ha chiesto."],
    ["around a tag", "«<0>Davvero</0>», ha detto.", "<0>Davvero</0>, ha detto."],
    ["in curly marks", "“Lo so,” ha detto.", "Lo so, ha detto."],
    ["in straight ones", "\"Lo so\", ha detto.", "Lo so, ha detto."],
    ["in French ones", "« Je sais », a-t-il dit.", "Je sais, a-t-il dit."],
    ["in German ones", "„Ich weiß“, sagte er.", "Ich weiß, sagte er."],
  ])("loses the marks around speech %s", (_what, before, after) => {
    expect(unify(before, bare, "it", "I know, he said.")).toBe(after);
  });

  it("keeps them around a word, and where the author has some", () => {
    const word = "Tanti di quei «avrei dovuto». Potrei costruirci delle case.";
    expect(unify(word, bare, "it", "So many of those.")).toBe(word);
    const title = "«Quando tornerò a casa?» di Li Shang-Yin.";
    expect(unify(title, bare, "it", "“When Will I Be Home?” by Li Shang-Yin.")).toBe(title);
  });

  it("keeps a mark that has no other", () => {
    expect(unify("«Vieni, disse.", bare, "it", "Come, he said.")).toBe("«Vieni, disse.");
  });

  it("changes nothing in the other books", () => {
    expect(unify("«Vieni», disse.", { apostrophe: null, quotes: null }, "it", "Come, he said.")).toBe("«Vieni», disse.");
  });
});

describe("one text, written the way the book is", () => {
  it.each([
    ["between letters", "Non l'ho visto nell'acqua", "Non l’ho visto nell’acqua"],
    ["against a tag", "l'<0>app</0> e dell'<1></1>", "l’<0>app</0> e dell’<1></1>"],
    ["at the end of a cut word", "Un po' di pane, va' via.", "Un po’ di pane, va’ via."],
    ["before a decade", "Negli anni '80 e nel '68", "Negli anni ’80 e nel ’68"],
    ["within brackets", "(l'altro)", "(l’altro)"],
    ["a pair of quotes", "Disse \"vieni\" e uscì.", "Disse “vieni” e uscì."],
    ["quotes around a tag", "\"<0>Vieni</0>\", disse.", "“<0>Vieni</0>”, disse."],
    ["quotes of the other family", "«Vieni», disse.", "“Vieni”, disse."],
    ["several pairs", "\"Sì\", \"no\" (\"forse\").", "“Sì”, “no” (“forse”)."],
  ])("changes %s", (_what, before, after) => {
    expect(unify(before, curly, "it")).toBe(after);
  });

  it("goes the other way too", () => {
    expect(unify("Disse “l’altro” un po’ tardi, negli anni ’80.", straight, "it"))
      .toBe("Disse \"l'altro\" un po' tardi, negli anni '80.");
    expect(unify("Disse \"vieni\".", angled, "it")).toBe("Disse «vieni».");
  });

  it.each([
    ["a string in code", "Scrivi print(\"ciao\") e poi f'Hello'."],
    ["an attribute", "Aggiungi class=\"box\" al tag."],
    ["a python prefix", "Usa f'Hello' oppure r'x'."],
    ["a quoted word", "La modalità 'strict' è attiva."],
    ["a quote left open", "Disse \"vieni e uscì."],
    ["inches", "Uno schermo da 5\" e uno da 7\"."],
    ["quotes within quotes", "«Ha detto \"vieni\" e basta», disse."],
    ["a line of code", "const nome = 'l\\'altro';"],
    ["an accent written as an apostrophe", "E' tardi."],
  ])("leaves %s alone", (_what, text) => {
    expect(unify(text, curly, "it")).toBe(text);
  });

  it("does not take the end of a quotation for an apostrophe", () => {
    expect(unify("La parola ‘acqua’ e l’altra", straight, "it")).toBe("La parola ‘acqua’ e l'altra");
  });

  it("changes nothing it has no opinion about", () => {
    const text = "l'altro \"vieni\"";
    expect(unify(text, { apostrophe: null, quotes: null }, "it")).toBe(text);
  });

  it("is settled after one pass", () => {
    const once = unify("L'altro disse \"un po' tardi\".", curly, "it");
    expect(unify(once, curly, "it")).toBe(once);
  });
});
