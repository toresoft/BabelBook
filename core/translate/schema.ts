import { languageName } from "./instructions.ts";
import type { Declaration } from "./observed.ts";
import type { ParsedResponse, TranslationRequest } from "./types.ts";
import { preamble } from "./wire.ts";

/**
 * The answer's shape, imposed instead of asked for.
 *
 * Everything the text contract spends words on — a header, a marker per unit,
 * a terminator, a worked example, and the four paragraphs explaining them — is
 * this object. A provider that enforces a schema cannot return prose, cannot
 * merge two units, and cannot stop halfway without the answer failing to
 * parse; so the instructions no longer have to argue for any of it, and can
 * spend themselves on the translation instead.
 *
 * `additionalProperties: false` throughout: a model that invents a field is
 * inventing structure, and this is the one contract that can say no.
 */
export const TRANSLATION_SCHEMA = {
  type: "object",
  properties: {
    units: {
      type: "array",
      description: "One entry per requested unit, in the order they were given.",
      items: {
        type: "object",
        properties: {
          id: { type: "string", description: "The unit's id, copied exactly." },
          text: { type: "string", description: "The translation." },
        },
        required: ["id", "text"],
        additionalProperties: false,
      },
    },
    names: {
      type: "array",
      description:
        "Recurring proper names this answer rendered: the source form and the"
        + " rendering you chose. Only names that recur; omit the array otherwise.",
      items: {
        type: "object",
        properties: {
          source: { type: "string", description: "The name as it appears in the source." },
          target: { type: "string", description: "The rendering used in the translation." },
        },
        required: ["source", "target"],
        additionalProperties: false,
      },
    },
  },
  required: ["units"],
  additionalProperties: false,
} as const;

/**
 * Every unit of the chunk, each behind the line that names it.
 *
 * The bare id, where the text contract writes `[u:<id>]`. That marker is the
 * other contract's protocol, and its parser strips it back off before an id
 * is ever compared; this contract has nothing that strips anything, because
 * the schema asks for the id copied exactly as it arrives. So an id that
 * arrives wrapped comes back wrapped — as `[u:<id>]`, or as `u:<id>` from a
 * model that unwraps half of it — and matches no unit that was requested.
 * Level 4 then refuses the chunk twice over, unknown for every id that came
 * and missing for every id that was asked, until the attempts run out and a
 * chapter falls back untranslated.
 */
function unitLines(request: TranslationRequest): string[] {
  return request.units.flatMap((unit) => [unit.id, unit.source]);
}

/**
 * The chunk, for a provider that will impose the shape.
 *
 * The same preamble and the same units as the text contract — none of that is
 * about how the answer comes back — and a closing line that names the language
 * where the work is asked for, which is the one thing the schema cannot say.
 * Only the labelling differs, and only because a marker is a way of answering.
 */
export function buildSchemaPayload(request: TranslationRequest): string {
  if (request.units.length === 0) {
    throw new Error("buildSchemaPayload: nothing to translate");
  }

  return [
    ...preamble(request),
    "",
    `Translate the ${request.units.length} units below into `
      + `${languageName(request.context.targetLanguage)}.`,
    "",
    ...unitLines(request),
  ].join("\n");
}

/**
 * The id, with the other contract's marker taken off if it came back wearing
 * one.
 *
 * The payload no longer puts it there, which is where this was fixed. This is
 * the second lock, for the model that wraps an id anyway: the marker contract
 * is what most of them have read, and `[u:<id>]` — or `u:<id>`, half unwrapped
 * — is a plausible thing to write when asked for an id copied exactly. The
 * text parser takes exactly this marker off exactly this string; a reader
 * meant to be its mirror should not be the one that keeps it. What it buys is
 * a chunk that would otherwise be rejected whole, twice, and fall back
 * untranslated.
 */
function identifier(id: string): string {
  const wrapped = /^\[u:(.+)\]$/.exec(id.trim());
  return (wrapped === null ? id.trim() : wrapped[1]!.trim()).replace(/^u:/, "");
}

function entry(value: unknown): { unitId: string; text: string } | null {
  if (typeof value !== "object" || value === null) return null;
  const { id, text } = value as { id?: unknown; text?: unknown };
  return typeof id === "string" && typeof text === "string"
    ? { unitId: identifier(id), text: text.trim() }
    : null;
}

function declaration(value: unknown): Declaration | null {
  if (typeof value !== "object" || value === null) return null;
  const { source, target } = value as { source?: unknown; target?: unknown };
  return typeof source === "string" && typeof target === "string"
    ? { source, target }
    : null;
}

/**
 * The answer, read into the shape the text parser produces.
 *
 * Deliberately the same `ParsedResponse`: the six levels of `validate` are
 * about what a translation must be, not about how it travelled, and a second
 * validator for the second contract would be two rules for one question.
 *
 * A broken or wrongly shaped answer becomes `declared: null`, which level 1
 * already knows how to refuse — the same answer it gives to prose where a
 * block was asked for. `declared` is the number of entries that survived
 * reading rather than a number the model announced: under this contract there
 * is nothing for it to announce, so level 2 can no longer fire and level 4 is
 * what reports whatever is missing.
 */
export function parseSchemaResponse(raw: string): ParsedResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { declared: null, lines: [], terminated: false, names: [] };
  }

  const units = (parsed as { units?: unknown })?.units;
  if (!Array.isArray(units)) return { declared: null, lines: [], terminated: false, names: [] };

  const declared = (parsed as { names?: unknown })?.names;
  const names = Array.isArray(declared)
    ? declared.map(declaration).filter((name) => name !== null)
    : [];

  const lines = units.map(entry).filter((line) => line !== null);
  return { declared: lines.length, lines, terminated: true, names };
}
