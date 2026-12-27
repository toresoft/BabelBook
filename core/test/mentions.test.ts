import { describe, expect, it } from "vitest";
import { countMentions, mentions, renders } from "../translate/mentions.ts";

describe("mentions", () => {
  /**
   * Production break: a term was looked for as a run of letters. On a real
   * book `e` and `ts` were found in two thousand units that never used them,
   * and each of those carried a rule about nothing in front of its text.
   */
  it.each([
    ["ts", "It consists of parts."],
    ["e", "The hangar."],
    ["let", "A triplet of bullets"],
    ["host", "The ghost"],
    ["tool", "read tool_choice"],
    ["com", "This comes with a comma"],
    ["deploy", "The deployment"],
  ])("does not find %s inside another word", (term, text) => {
    expect(mentions(text, term)).toBe(false);
  });

  it.each([
    ["ts", "Save it as main.ts, then run"],
    ["creek", "Down to the <0>creek</0>."],
    ["creek", "the creek's bed"],
    ["Node.js", "Install Node.js first"],
    ["C++", "written in C++ and C"],
    ["Grand Junction", "from Grand\n  Junction on"],
  ])("finds %s as a word of its own", (term, text) => {
    expect(mentions(text, term)).toBe(true);
  });

  /** The rule is about the word, and a word does not stop being it at the start of a sentence. */
  it.each([
    ["creek", "Creek water is cold."],
    ["creek", "THE CREEK"],
    ["Grand Junction", "GRAND JUNCTION"],
  ])("finds %s however the sentence capitalises it", (term, text) => {
    expect(mentions(text, term)).toBe(true);
  });

  /** A capital the term insists on is what tells the name from the ordinary word. */
  it.each([
    ["Go", "They go home."],
    ["US", "Give us time."],
    ["AI", "the ai module"],
    ["Apple", "an apple a day"],
  ])("does not take an ordinary word for the name %s", (term, text) => {
    expect(mentions(text, term)).toBe(false);
  });

  it.each([
    ["creek", "Two creeks meet here."],
    ["API", "The APIs we call"],
    ["API key", "Rotate your API keys."],
    ["sandbox", "Both sandboxes failed"],
    ["box", "Three boxes"],
    ["Zwerg", "Die Zwergen kamen"],
  ])("finds %s when it is inflected", (term, text) => {
    expect(mentions(text, term)).toBe(true);
  });

  it.each([
    ["US", "It uses less."],
    ["HTTP", "over HTTPS only"],
    ["go", "it goes on"],
    ["car", "She took care of the card."],
  ])("does not take another word for an inflection of %s", (term, text) => {
    expect(mentions(text, term)).toBe(false);
  });

  /** Where words are not written apart, the letters next to a term say nothing. */
  it("finds a term in a script that puts no space between words", () => {
    expect(mentions("那个精灵来了", "精灵")).toBe(true);
  });

  it("finds nothing for a term that is empty", () => {
    expect(mentions("anything", " ")).toBe(false);
  });
});

/**
 * The mark is the typesetter's, not the word's: a term approved as it was read
 * in one chapter has to be found in the next, which was typed the other way.
 */
describe("an apostrophe", () => {
  it.each([
    ["Hell's Gate", "They reached Hell’s Gate."],
    ["Hell’s Gate", "They reached Hell's Gate."],
  ])("is the same however it is drawn: %s", (term, text) => {
    expect(mentions(text, term)).toBe(true);
    expect(countMentions(text, term)).toBe(1);
  });

  it("does not make a translation look as if it had dropped its rendering", () => {
    expect(renders("Raggiunsero la Porta dell’Inferno.", "Porta dell'Inferno")).toBe(true);
    expect(renders("Raggiunsero la Porta dell'Inferno.", "Porta dell’Inferno")).toBe(true);
  });
});

describe("countMentions", () => {
  it("counts every place, whatever its form", () => {
    expect(countMentions("Creek by creek, the creeks met. No creekside.", "creek")).toBe(3);
  });
});

describe("renders", () => {
  it("accepts the rendering at the start of a sentence", () => {
    expect(renders("Torrente in piena.", "torrente")).toBe(true);
  });

  it("refuses a text the rendering is not in", () => {
    expect(renders("Ruscello in piena.", "torrente")).toBe(false);
  });
});
