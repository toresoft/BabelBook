import { describe, expect, it } from "vitest";
import { buildEpub } from "./corpus/build.ts";
import { readEpub, writeEpub } from "../epub/zip.ts";
import { extract } from "../epub/blocks.ts";
import { inspect } from "../epub/inspect.ts";
import { checkInvariants } from "../epub/invariants.ts";

async function model(spec: Parameters<typeof buildEpub>[0]) {
  return inspect((await readEpub(await buildEpub(spec))).entries);
}

const base = { documents: [{ path: "OEBPS/c1.xhtml", xhtml: `<p id="p1">Hi</p>` }], language: "en" };

describe("checkInvariants", () => {
  it("passes when the book is compared with itself", async () => {
    const m = await model(base);
    const results = checkInvariants({
      before: m, after: m, units: [], skippedDocs: [],
      targetLanguage: "en", overlaysRemoved: null, skeletonIdentity: true,
    });
    expect(results.filter((r) => !r.ok && !r.skipped)).toEqual([]);
    expect(results.map((r) => r.id)).toContain("I22");
  });

  it("declares an invariant skipped instead of faking a pass", async () => {
    const m = await model(base);
    const results = checkInvariants({
      before: m, after: m, units: [], skippedDocs: [],
      targetLanguage: "en", overlaysRemoved: null, skeletonIdentity: true,
    });
    expect(results.find((r) => r.id === "I11")?.skipped).toBe(true);
  });

  /** The writer puts the type right, and putting it right is not damage to the book. */
  it("passes a book that came with a newline after its type and goes out without", async () => {
    const { entries } = await readEpub(await buildEpub(base));
    const found = entries.map((entry) => entry.path === "mimetype"
      ? { ...entry, bytes: Buffer.from("application/epub+zip\n") } : entry);
    const results = checkInvariants({
      before: inspect(found), after: inspect((await readEpub(await writeEpub(found))).entries),
      units: [], skippedDocs: [], targetLanguage: "en", overlaysRemoved: null, skeletonIdentity: true,
    });
    expect(results.filter((r) => !r.ok && !r.skipped)).toEqual([]);
  });

  it("fails I8 when the unique identifier changed", async () => {
    const before = await model(base);
    const after = await model({ ...base, identifier: "urn:uuid:99999999-9999-9999-9999-999999999999" });
    const results = checkInvariants({
      before, after, units: [], skippedDocs: [],
      targetLanguage: "en", overlaysRemoved: null, skeletonIdentity: true,
    });
    expect(results.find((r) => r.id === "I8")?.ok).toBe(false);
  });

  /**
   * What we cannot put back we do not touch, and I15 is what makes that a
   * promise. It used to refuse the book for having such a paragraph at all,
   * after the other twenty-eight thousand had been translated and paid for.
   */
  describe("I15, on a paragraph nobody could touch", () => {
    const page = (body: string) => ({
      documents: [{ path: "OEBPS/c1.xhtml", xhtml: body }], language: "en",
    });
    const was = "<p>One</p><p>If <![CDATA[a < b]]> then</p><p>If <![CDATA[a < b]]> then</p>";
    const judge = async (is: string) => {
      const original = await readEpub(await buildEpub(page(was)));
      const { units } = extract({
        source: original.get("OEBPS/c1.xhtml")!.toString("utf8"), doc: "OEBPS/c1.xhtml",
      });
      expect(units.filter((unit) => unit.state === "uncomposable")).toHaveLength(2);
      return checkInvariants({
        before: inspect(original.entries), after: await model(page(is)), units, skippedDocs: [],
        targetLanguage: "en", overlaysRemoved: null, skeletonIdentity: true,
      }).find((r) => r.id === "I15")!;
    };

    it("passes when it is where it was, word for word", async () => {
      expect(await judge(was.replace("One", "Uno, e qualche parola in piu'"))).toMatchObject({ ok: true });
    });

    it("fails when one of them came out different, and names it", async () => {
      const result = await judge("<p>One</p><p>If <![CDATA[a < b]]> then</p><p>If then</p>");

      expect(result.ok).toBe(false);
      expect(result.details).toEqual([expect.stringContaining("OEBPS/c1.xhtml#3")]);
    });
  });

  /**
   * Production break: a contents page scraped with `<script async defer>` in it
   * was refused as our damage. Nobody could cure it — the defect is in the file
   * the reader gave us — and the book had been translated to the last unit.
   */
  describe("I12, when the book arrives broken", () => {
    const page = (body: string) => ({
      documents: [{ path: "OEBPS/c1.xhtml", xhtml: body }], language: "en",
    });
    const check = async (was: string, is: string) => {
      const results = checkInvariants({
        before: await model(page(was)), after: await model(page(is)), units: [],
        skippedDocs: [], targetLanguage: "en", overlaysRemoved: null, skeletonIdentity: true,
      });
      return results.find((r) => r.id === "I12")!;
    };

    it("does not blame the run for a defect that was already there", async () => {
      expect(await check(
        `<p>One</p><script src="a.js" defer></script>`,
        `<p>Uno, e più lungo</p><script src="a.js" defer></script>`,
      )).toMatchObject({ ok: true });
    });

    it("still fails a document the run broke", async () => {
      const found = await check(`<p>One</p>`, `<p>Uno</p><script src="a.js" defer></script>`);
      expect(found.ok).toBe(false);
      expect(found.details[0]).toContain("OEBPS/c1.xhtml");
    });

    it("still sees new damage beside the old", async () => {
      expect(await check(
        `<p>One</p><script src="a.js" defer></script>`,
        `<p>Uno</b></p><script src="a.js" defer></script>`,
      )).toMatchObject({ ok: false });
      expect(await check(
        `<p>One</p><script src="a.js" defer></script>`,
        `<p hidden>Uno</p><script src="a.js" defer></script>`,
      )).toMatchObject({ ok: false });
    });
  });
});
