import { describe, expect, it } from "vitest";
import { buildSchemaPayload, parseSchemaResponse, TRANSLATION_SCHEMA } from "../translate/schema.ts";
import { parseResponse } from "../translate/wire.ts";
import { buildSchemaSystem } from "../translate/instructions.ts";
import { validate } from "../translate/validate.ts";
import type { ChunkContext } from "../translate/types.ts";
import type { TranslationUnit } from "../epub/index.ts";

const unit = (n: number, source: string): TranslationUnit => ({
  id: `c1.xhtml#${n}`, kind: "block", doc: "c1.xhtml", ordinal: n,
  range: [n, n + source.length], source, raw: source, state: "translate",
});

const context: ChunkContext = {
  chapter: { doc: "c1.xhtml", position: 1, total: 3 }, sourceLanguage: "en", targetLanguage: "it",
  before: [], after: [], interleaved: [],
};

describe("the schema contract", () => {
  /**
   * The whole point: the shape is imposed by the provider, so the words do not
   * have to carry it. What is left is the work.
   */
  it("says almost nothing about the format, because it does not have to", () => {
    const system = buildSchemaSystem({ units: [unit(1, "One")], context, terms: [] });

    expect(system.length).toBeLessThan(700);
    expect(system).not.toContain("UNITS");
    expect(system).not.toContain("END");
    expect(system.split("\n")[0]).toContain("Italian");
    expect(system.split("\n").filter((l) => l !== "").at(-1)).toContain("Italian");
  });

  /** The rules that are about translating are the same under both contracts. */
  it("keeps the rules that have nothing to do with the format", () => {
    const system = buildSchemaSystem({ units: [unit(1, "One")], context, terms: [] });

    expect(system.toLowerCase()).toContain("placeholder");
    expect(system.toLowerCase()).toMatch(/command|code|console/);
    expect(system.toLowerCase()).toContain("register");
  });

  it("sends the units with their ids, and the terminology, like the other contract", () => {
    const payload = buildSchemaPayload({
      units: [unit(1, "One"), unit(2, "Two")], context,
      terms: [{ source: "n8n", rule: "dnt", origin: "extracted" }],
    });

    expect(payload).toContain("c1.xhtml#1");
    expect(payload).toContain("c1.xhtml#2");
    expect(payload).toContain("n8n");
    expect(payload).toContain("Italian");
    expect(payload).not.toContain("UNITS 2");
    expect(payload.trimEnd().endsWith("END")).toBe(false);
  });

  /**
   * The one thing this contract cannot afford to get wrong. The answer is
   * matched by id, and the schema asks for the id copied exactly as it
   * arrives — so what arrives has to be the id. Wrapped in the other
   * contract's marker it arrives as `[u:<id>]`, comes back as `[u:<id>]` or
   * `u:<id>`, and level 4 refuses every unit of the chunk twice over: unknown
   * for what came, missing for what was asked.
   */
  it("shows the id it asks to have copied back, with nothing around it", () => {
    const units = [unit(1, "One"), unit(2, "Two")];
    const payload = buildSchemaPayload({ units, context, terms: [] });

    const labels = payload.split("\n").filter((line) => line.includes("c1.xhtml#"));
    expect(labels).toEqual(["c1.xhtml#1", "c1.xhtml#2"]);

    const answer = JSON.stringify({
      units: [{ id: labels[0], text: "Uno" }, { id: labels[1], text: "Due" }],
    });
    const validation = validate(answer, units, "stop", "it", "schema");

    expect(validation.rejections).toEqual([]);
    expect([...validation.accepted.keys()]).toEqual(["c1.xhtml#1", "c1.xhtml#2"]);
  });

  it("declares a shape that names an id and a text per unit", () => {
    const units = (TRANSLATION_SCHEMA as Record<string, any>).properties.units;
    expect(units.type).toBe("array");
    expect(Object.keys(units.items.properties).sort()).toEqual(["id", "text"]);
    expect(units.items.required.sort()).toEqual(["id", "text"]);
  });
});

describe("parseSchemaResponse", () => {
  it("reads the answer into the same shape the text parser produces", () => {
    const parsed = parseSchemaResponse(JSON.stringify({
      units: [{ id: "c1.xhtml#1", text: "Uno" }, { id: "c1.xhtml#2", text: "Due" }],
    }));

    expect(parsed).toEqual({
      declared: 2,
      lines: [{ unitId: "c1.xhtml#1", text: "Uno" }, { unitId: "c1.xhtml#2", text: "Due" }],
      terminated: true,
      names: [],
    });
  });

  /** Level 1 catches it, exactly as it catches prose where a block was asked for. */
  it("answers with no structure when the JSON is broken or the wrong shape", () => {
    const none = { declared: null, lines: [], terminated: false, names: [] };
    expect(parseSchemaResponse("{ not json")).toEqual(none);
    expect(parseSchemaResponse(JSON.stringify({ translations: [] }))).toEqual(none);
    expect(parseSchemaResponse(JSON.stringify({ units: "no" }))).toEqual(none);
  });

  /**
   * The payload no longer wraps an id, but a model can still wrap one: the
   * marker contract is what most of them have seen, and half-unwrapping it to
   * `u:<id>` is what this one did. The cost of refusing is a whole chunk,
   * twice rejected and finally fallen back, so the wrapper comes off here —
   * the same thing the text parser does with the same marker, in the reader
   * that is the mirror of it.
   */
  it("takes the marker off an id that came back wearing one", () => {
    const parsed = parseSchemaResponse(JSON.stringify({
      units: [
        { id: "[u:c1.xhtml#1]", text: "Uno" },
        { id: "u:c1.xhtml#2", text: "Due" },
        { id: "c1.xhtml#3", text: "Tre" },
      ],
    }));

    expect(parsed.lines).toEqual([
      { unitId: "c1.xhtml#1", text: "Uno" },
      { unitId: "c1.xhtml#2", text: "Due" },
      { unitId: "c1.xhtml#3", text: "Tre" },
    ]);
  });

  /** An entry that is not a pair of strings is dropped, and level 4 will say so. */
  it("drops an entry that is not an id and a text", () => {
    const parsed = parseSchemaResponse(JSON.stringify({
      units: [{ id: "c1.xhtml#1", text: "Uno" }, { id: 7, text: "Due" }, { id: "c1.xhtml#3" }],
    }));

    expect(parsed.lines).toEqual([{ unitId: "c1.xhtml#1", text: "Uno" }]);
    expect(parsed.declared).toBe(1);
  });
});

describe("TRANSLATION_SCHEMA", () => {
  it("offers names as an optional sibling of units", () => {
    expect(TRANSLATION_SCHEMA.required).toEqual(["units"]);
    expect(TRANSLATION_SCHEMA.properties).toHaveProperty("names");
  });
});

describe("parseSchemaResponse", () => {
  it("reads the declared renderings", () => {
    const parsed = parseSchemaResponse(JSON.stringify({
      units: [{ id: "c1#1", text: "La Contea è verde." }],
      names: [{ source: "Shire", target: "Contea" }],
    }));
    expect(parsed.names).toEqual([{ source: "Shire", target: "Contea" }]);
  });

  it("reports no names when the answer declares none", () => {
    const parsed = parseSchemaResponse(JSON.stringify({
      units: [{ id: "c1#1", text: "La Contea è verde." }],
    }));
    expect(parsed.names).toEqual([]);
  });

  it("drops an entry that is not two strings", () => {
    const parsed = parseSchemaResponse(JSON.stringify({
      units: [{ id: "c1#1", text: "x" }],
      names: [{ source: "Shire" }, { source: "Bree", target: "Brea" }, "Gondor"],
    }));
    expect(parsed.names).toEqual([{ source: "Bree", target: "Brea" }]);
  });

  it("survives names that is not an array", () => {
    const parsed = parseSchemaResponse(JSON.stringify({
      units: [{ id: "c1#1", text: "x" }], names: "Contea",
    }));
    expect(parsed.names).toEqual([]);
  });
});

describe("parseResponse", () => {
  it("declares no names: the marker contract does not ask for them", () => {
    const parsed = parseResponse("UNITS 1\n[u:c1#1]\nLa Contea è verde.\nEND");
    expect(parsed.names).toEqual([]);
  });
});
