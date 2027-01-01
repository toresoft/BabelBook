import { describe, expect, it } from "vitest";
import { excerptOf } from "../main/terms/excerpt.ts";

/**
 * The sentence a term is judged by.
 *
 * What the extraction keeps is the whole paragraph, and a paragraph of a real
 * book is a screenful: shown in every row it buries the word it was meant to
 * explain.
 */
describe("the sentence a term is shown in", () => {
  const whole = (found: ReturnType<typeof excerptOf>): string =>
    found === null ? "" : found.before + found.term + found.after;

  it("is the one the term is in, cut around the term", () => {
    expect(excerptOf(
      "It was a cold morning and nobody had slept. Then a White Rabbit with pink eyes ran close by her. She did not think it strange at all.",
      "White Rabbit",
    )).toEqual({
      before: "Then a ", term: "White Rabbit", after: " with pink eyes ran close by her.",
    });
  });

  it("marks the word as the book writes it there, not as the list does", () => {
    expect(excerptOf("Dwarfs sang all night long in the great hall.", "dwarf")?.term).toBe("Dwarfs");
  });

  it("does not take a word for a piece of a longer one", () => {
    expect(excerptOf("The chartreuse cat sat on the art of the old king.", "art"))
      .toMatchObject({ before: "The chartreuse cat sat on the ", term: "art" });
  });

  it("carries none of the placeholders that stand for the markup", () => {
    expect(whole(excerptOf("The <0>Mock</0> Turtle sighed <1/>deeply, and looked at Alice again.", "Mock Turtle")))
      .toBe("The Mock Turtle sighed deeply, and looked at Alice again.");
  });

  it("reads on into the next sentence when its own says too little", () => {
    expect(whole(excerptOf("Call me Ishmael. Some years ago I went to sea for the first time.", "Ishmael")))
      .toBe("Call me Ishmael. Some years ago I went to sea for the first time.");
  });

  it("shortens a sentence that never ends, and keeps the term in it", () => {
    const long = `${"and then the rain came down ".repeat(20)}upon Rivendell ${"while the wind went on ".repeat(20)}`;
    const found = excerptOf(long, "Rivendell")!;

    expect(found.term).toBe("Rivendell");
    expect(whole(found).length).toBeLessThanOrEqual(170);
    expect(found.before.startsWith("…")).toBe(true);
    expect(found.after.endsWith("…")).toBe(true);
    // Cut between words: half a word is a word the book does not have.
    expect(long).toContain(found.before.slice(1).trim());
    expect(found.before.slice(1)).toMatch(/^(and|then|the|rain|came|down) /);
  });

  it("says what it has when the term is not written in it as it is", () => {
    expect(excerptOf("He walked on without a word.", "Rivendell"))
      .toEqual({ before: "He walked on without a word.", term: "", after: "" });
  });

  it("is nothing for a term that came with no paragraph", () => {
    expect(excerptOf(null, "Rivendell")).toBeNull();
    expect(excerptOf("  ", "Rivendell")).toBeNull();
  });
});
