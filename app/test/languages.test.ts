import { describe, expect, it } from "vitest";
import { sameLanguage } from "../shared/languages.ts";

/**
 * Production break: documentation in English whose package said `it` was about
 * to be translated from Italian into Italian — twenty-eight thousand units of
 * it — and nothing on any screen had raised an eyebrow.
 */
describe("a book already in the language it is going into", () => {
  it.each([
    ["it", "it"],
    ["IT", "it"],
    [" it-CH ", "it"],
    ["pt", "pt-BR"],
  ])("is recognised in %j → %j", (source, target) => {
    expect(sameLanguage(source, target)).toBe(true);
  });

  it.each([
    ["en", "it"],
    ["ita", "it"],
    // Nobody has said, which is a question another screen already asks.
    [null, "it"],
    ["", "it"],
  ])("is not claimed of %j → %j", (source, target) => {
    expect(sameLanguage(source, target)).toBe(false);
  });
});
