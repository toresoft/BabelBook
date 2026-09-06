import { describe, expect, it } from "vitest";
import { CANDIDATES_VERSION } from "../../core/translate/versions.ts";
import { candidatesKey } from "../main/run/candidates-key.ts";
import { codeIndexKey } from "../main/run/code-index-key.ts";

/**
 * A key of its own, derived from the run's.
 *
 * The terminology is a different piece of work from the translation: a
 * different prompt asked a different question. Putting its version in the
 * shared key would throw away a translated book every time the way terms are
 * found is corrected.
 */
describe("the candidates key", () => {
  it("changes when the run's key changes", () => {
    expect(candidatesKey("a")).not.toBe(candidatesKey("b"));
  });

  it("changes when the version changes, and the run's key does not", () => {
    expect(candidatesKey("a", CANDIDATES_VERSION))
      .not.toBe(candidatesKey("a", CANDIDATES_VERSION + 1));
  });

  it("is the same key twice for the same inputs", () => {
    expect(candidatesKey("a")).toBe(candidatesKey("a"));
  });

  /** Two phases keyed off the same run must not collide in the same table. */
  it("is not the code index's key", () => {
    expect(candidatesKey("a")).not.toBe(codeIndexKey("a"));
  });
});
