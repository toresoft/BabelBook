import { describe, expect, it } from "vitest";
import { strayed } from "../translate/tense.ts";

const run = (texts: string[], doc = "c1") =>
  texts.map((text, at) => ({ id: `${doc}#${at + 1}`, doc, text }));
const all = (length: number) => Array.from({ length }, (_, at) => `c1#${at + 1}`);

/** The start of a chapter, as one answer told it after the book had settled on the other tense. */
const REMOTO = [
  "L’altro vecchio, gracchiò Bangley. Fu la prima cosa che disse.",
  "Pops abbozzò un mezzo sorriso che gli attraversò tutta la faccia.",
  "Tirai fuori il fucile dalle cinghie sulla slitta.",
];
const PROSSIMO = [
  "Ho annuito. Lei è uscita senza dire niente.",
  "Bangley ha sputato e si è voltato verso la torre.",
  "Abbiamo mangiato in silenzio, poi siamo tornati all'hangar.",
  "Ho tirato fuori i quattro pezzi della canna.",
  "Pops mi ha guardato. Non ha detto nulla.",
];

/**
 * A book settles its past tense once, and one answer in thirty forgets it: on
 * a real novel told in the passato prossimo, one request of fifty-four
 * paragraphs came back in the passato remoto from its first line to its last.
 */
describe("paragraphs told in the other past", () => {
  it("are a stretch of the passato remoto in a book told in the passato prossimo", () => {
    expect(strayed(run([...PROSSIMO, ...REMOTO, ...PROSSIMO]), "prossimo", "it")).toEqual(["c1#6", "c1#7", "c1#8"]);
  });

  it("are found around the ones that tell nothing, or that got it right", () => {
    expect(strayed(run([REMOTO[0]!, "Già.", REMOTO[1]!, PROSSIMO[0]!, REMOTO[2]!]), "prossimo", "it"))
      .toEqual(["c1#1", "c1#3", "c1#5"]);
  });

  /** A quotation, a memory, a set phrase: one paragraph may have its reasons. */
  it("are not one or two on their own", () => {
    expect(strayed(run([...PROSSIMO, REMOTO[0]!, REMOTO[1]!, ...PROSSIMO, REMOTO[2]!]), "prossimo", "it")).toEqual([]);
  });

  it("are not counted from one chapter into the next", () => {
    expect(strayed([...run(REMOTO.slice(0, 2), "c1"), ...run(REMOTO.slice(2), "c2")], "prossimo", "it")).toEqual([]);
  });

  /**
   * Everybody speaks in the passato prossimo, in a book told in the remoto
   * too. The longest conversation measured without one "disse" was ten.
   */
  it("are not a conversation in a book told in the passato remoto", () => {
    const talk = Array.from({ length: 10 }, (_, at) => `Hai visto il numero ${at}? L'ho preso io.`);
    expect(strayed(run([...REMOTO, ...talk, ...REMOTO]), "remoto", "it")).toEqual([]);
  });

  it("are a whole answer in the passato prossimo in a book told in the remoto", () => {
    const told = Array.from({ length: 14 }, (_, at) => PROSSIMO[at % PROSSIMO.length]!);
    expect(strayed(run(told), "remoto", "it")).toEqual(all(14));
  });

  it("are not looked for where nobody settled a tense, or in a language not known", () => {
    expect(strayed(run(REMOTO), undefined, "it")).toEqual([]);
    expect(strayed(run(REMOTO), "", "it")).toEqual([]);
    expect(strayed(run(REMOTO), "prossimo", "pt")).toEqual([]);
    expect(strayed(run(REMOTO), "prossimo", "it-IT")).toEqual(all(3));
  });

  it("are not the ones that quote somebody", () => {
    const quoted = REMOTO.map((text) => `Sul muro c'era scritto «${text}» e nient'altro.`);
    expect(strayed(run(quoted), "prossimo", "it")).toEqual([]);
  });

  /** Each of these stood in the real book, and none of them is a verb of the past. */
  it.each([
    ["a participle", "Occhi chiusi, panni stesi, il cuore appeso a un filo."],
    ["a participle after its auxiliary", "Li ho presi. Si è messo a ridere. L'hanno appena corso."],
    ["a plural", "I pendii, gli stridii e i borbottii dei mortai, tra i ghiacciai."],
    ["a future", "Avrò tempo, dirò di sì, partirò domani e saprò cosa fare."],
    ["an adverb", "Così, ormai, lunedì, però, perciò, semmai."],
    ["a name", "Un volo da Shanghai alle Hawaii passando per Forlì."],
    // These came from manuals, where the same endings belong to other things.
    ["a brand", "OpenAI. CrewAI, OpenAI: tre nomi."],
    ["an address or a package", "Vedi https://platform.openai.com/docs, crewai.com e openai_guardrails.py."],
    ["a present", "Se invii la richiesta, la avvii e poi la rinvii."],
    ["a borrowed phrase", "Il principio mise-en-place, detto anche mise en place."],
  ])("are not told by %s", (_what, text) => {
    expect(strayed(run([text, text, text, text]), "prossimo", "it")).toEqual([]);
  });
});
