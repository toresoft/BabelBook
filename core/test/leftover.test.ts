import { describe, expect, it } from "vitest";
import { leftInSource } from "../translate/leftover.ts";

const same = (text: string, from = "en", to = "it") => leftInSource(text, text, from, to);

/**
 * Production break: on a real novel a model handed back a hundred and
 * forty-eight paragraphs in English, one at a time, inside chapters it had
 * otherwise translated. The answer had every property the other levels ask
 * for, the book was declared finished, and the reader found out by reading.
 */
describe("prose handed back as it was", () => {
  it.each([
    "I smiled at him.",
    "They were staring at me now. Hungry like me. In a different way.",
    "<0>I lift my head from the pillow</0>",
    "He opened a pocket knife,<0/> picked his teeth.",
    "In 1996 he moved to a farm at the back of a great plain.",
  ])("knows it: %s", (text) => {
    expect(same(text)).toBe(true);
  });

  it("knows it through a capital or a space the model touched", () => {
    expect(leftInSource("I smiled  at him.", "i smiled at him.", "en", "it")).toBe(true);
  });

  it("knows it in the other languages a book comes in", () => {
    expect(same("Die Männer sind nicht nach Hause gekommen.", "de", "it")).toBe(true);
    expect(same("Elle ne savait pas que nous étions dans la maison.", "fr", "it")).toBe(true);
    expect(same("Он не знал, что мы были в доме.", "ru", "it")).toBe(true);
  });

  it("says nothing of a text that was translated", () => {
    expect(leftInSource("I smiled at him.", "Gli sorrisi.", "en", "it")).toBe(false);
  });

  /** Each of these is right as it is, and asking three times would not make it better. */
  it.each([
    ["a name", "Grand Junction"],
    ["a title", "Kook: What Surfing Taught Me About Love, Life, and Catching the Perfect Wave"],
    ["a reference", "[5] Manus AI, \"Context Engineering for AI Agents: Lessons from Building Manus,\" <0>Manus Blog</0>, 2025. <1>https://manus.im/blog/context</1>"],
    ["a reference in small letters", "Smith, J. (2020). The effect of sleep on the memory of older adults. pp. 12-19."],
    ["an address", "<0>https://docs.n8n.io/try-it-out/tutorial-first-workflow/</0>"],
    ["a line of code", "return email.includes('@') && email.includes('.');"],
    ["an import", "<0>1. import</0> <1>{ Injectable }</1> from <2>'@angular/core'</2>;"],
    ["a string in a listing", "<0> label: \"All about the app and you\",</0>"],
    ["a comment in a listing", "<0>9. </0><1>// Capitalize the first letter of a name</1>"],
    ["a compound", "Human-in-the-loop"],
    ["a label", "Fig.1: Model Context protocol"],
    ["two words", "Not me"],
  ])("leaves %s alone", (_what, text) => {
    expect(same(text)).toBe(false);
  });

  it("leaves alone a sentence that was already in the target language", () => {
    expect(same("Non sapeva che eravamo nella casa.", "en", "it")).toBe(false);
  });

  it("has nothing to say when the two languages are one", () => {
    expect(same("I smiled at him.", "en-US", "en-GB")).toBe(false);
  });

  it("has nothing to say of a language it does not know", () => {
    expect(same("I smiled at him.", "xx", "it")).toBe(false);
  });
});
