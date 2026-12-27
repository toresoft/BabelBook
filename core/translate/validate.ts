import type { TranslationUnit } from "../epub/index.ts";
import { languageName } from "./instructions.ts";
import { leftInSource } from "./leftover.ts";
import { misplaced, type Misplacement } from "./misplaced.ts";
import type { Declaration } from "./observed.ts";
import { parseSchemaResponse } from "./schema.ts";
import { foreignScript } from "./script.ts";
import { styleChoices, type BookStyle } from "./style-choices.ts";
import { strayed } from "./tense.ts";
import { parseResponse } from "./wire.ts";

export type RejectionCode =
  | "no-structure"          // level 1: no header, nothing to read
  | "count-mismatch"        // level 2: fewer or more units than declared
  | "cut-short"             // level 2: the budget ran out in the middle of this one
  | "empty-text"            // level 3: a unit came back with nothing in it
  | "marker-residue"        // level 3: a protocol marker inside a translation
  | "unknown-id"            // level 4: an id nobody asked for
  | "duplicate-id"          // level 4: the same unit answered twice
  | "missing-id"            // level 4: a requested unit never came back
  | "placeholder-mismatch"  // level 5: the markup did not survive
  | "wrong-script"          // level 6: answered in a language nobody asked for
  | "untranslated"          // level 7: a sentence handed back as it was
  | "misplaced"             // level 8: it reads like another unit's translation
  | "wrong-tense";          // level 9: it tells the story in the other past

export interface Rejection {
  /** Null when the fault is the answer's as a whole. */
  unitId: string | null;
  code: RejectionCode;
  detail: string;
}

export interface Validation {
  /** Unit id to translated text, for everything that passed all nine levels. */
  accepted: Map<string, string>;
  /**
   * What levels 8 and 9 turned away, as it came.
   *
   * The other levels know what they refuse is wrong; these doubt. Whoever
   * asks again may be told the same thing, and has to be able to believe it.
   */
  doubtful: Map<string, string>;
  rejections: Rejection[];
  /** The answer stopped because it ran out of output budget. */
  truncated: boolean;
  /**
   * The renderings the answer declared, carried through unjudged.
   *
   * They travel with the validation because this is where the answer was
   * already read: parsing it a second time to reach them would be paying twice
   * for the same string. Unjudged because the levels are about what a
   * translation must be, and a declared rendering is not a translation — what
   * makes one believable is the book, which this level does not hold.
   */
  names: Declaration[];
}

/** What the next attempt is told about each kind of doubt. */
const DOUBTS: Record<Misplacement, string> = {
  length: "its length is not that of a translation of this unit:"
    + " translate the whole of this unit, and nothing that belongs to another",
  twin: "it says the same as the unit next to it, whose source says something else:"
    + " translate each unit from its own source",
  between: "the units around it came back in each other's place:"
    + " translate each unit from its own source",
};

const MARKER_RESIDUE = /\[u:[^\]]+\]/;

/** The numbered placeholders a text carries, in the order they open. */
function placeholders(text: string): string[] {
  return [...text.matchAll(/<(\/?)(\d+)(\/?)>/g)].map((match) => match[0]);
}

/**
 * Whether the markup survived the translation.
 *
 * The comparison is on the multiset of markers, not on their order: a
 * translation is allowed — often required — to move an emphasis to where the
 * target language wants it. What it may not do is drop one, invent one, or
 * leave a pair unbalanced, because each of those makes the unit uncomposable.
 */
function placeholdersSurvived(source: string, translated: string): string | null {
  const before = placeholders(source).sort();
  const after = placeholders(translated).sort();

  if (before.join(",") !== after.join(",")) {
    return `expected ${before.join(" ") || "none"}, got ${after.join(" ") || "none"}`;
  }

  const open = new Map<string, number>();
  for (const marker of placeholders(translated)) {
    const parsed = /<(\/?)(\d+)(\/?)>/.exec(marker)!;
    if (parsed[3] === "/") continue;                      // self-contained
    const index = parsed[2];
    const delta = parsed[1] === "/" ? -1 : 1;
    const depth = (open.get(index) ?? 0) + delta;
    if (depth < 0) return `placeholder ${index} closes before it opens`;
    open.set(index, depth);
  }
  for (const [index, depth] of open) {
    if (depth !== 0) return `placeholder ${index} is left open`;
  }
  return null;
}

/**
 * A chunk's answer, held to nine levels.
 *
 * Each level stops what it catches and keeps everything else: a retry that
 * resent the whole chunk would pay again for units that were already right,
 * and would keep paying every time one unit in twenty came back wrong.
 *
 * Level 4 is the one that matters most. Ids are matched, never positions: an
 * answer whose units are plausible but shifted by one reads as a good
 * translation and puts every sentence in the wrong place.
 *
 * Level 6 is the one that had to be added after a book shipped. Five levels
 * all ask whether the answer has the right shape, and a translation into the
 * wrong language has exactly the right shape.
 *
 * Level 7 is the same lesson learnt again: an answer in no other language at
 * all has the right shape and the right script.
 *
 * Level 8 is what level 4 cannot do: the ids were right, and each paragraph
 * said what the next one says. It looks at the units together, because one
 * that is out of place is only strange beside its neighbours.
 *
 * Level 9 is about the book, which no answer sees: the tense was settled once
 * for all of them, was asked for, and this one was told in the other.
 */
export function validate(
  raw: string,
  requested: TranslationUnit[],
  finishReason: "stop" | "length" | "other",
  targetLanguage: string,
  /** Which contract the answer travelled under. The levels below are the same. */
  format: "text" | "schema",
  /** Null stands level 7 down: a book whose language is not known proves nothing. */
  sourceLanguage: string | null = null,
  /** What the book settled for all its parts. Level 9 stands down without it. */
  style: BookStyle = {},
): Validation {
  const truncated = finishReason === "length";
  const parsed = format === "schema" ? parseSchemaResponse(raw) : parseResponse(raw);
  const rejections: Rejection[] = [];

  // Level 1 — structure.
  if (parsed.declared === null) {
    return {
      accepted: new Map(),
      doubtful: new Map(),
      rejections: [{
        unitId: null,
        code: "no-structure",
        detail: format === "schema" ? "the answer is not the shape asked for" : "no UNITS header in the answer",
      }],
      truncated,
      names: parsed.names,
    };
  }

  // Level 2 — extraction. A truncated answer is short by definition, and
  // saying so twice would send the same chunk back for two reasons at once.
  if (parsed.lines.length !== parsed.declared && !truncated) {
    rejections.push({
      unitId: null,
      code: "count-mismatch",
      detail: `declared ${parsed.declared}, found ${parsed.lines.length}`,
    });
  }

  const wanted = new Map(requested.map((unit) => [unit.id, unit]));
  const seen = new Map<string, number>();
  for (const line of parsed.lines) {
    seen.set(line.unitId, (seen.get(line.unitId) ?? 0) + 1);
  }

  const accepted = new Map<string, string>();
  // An answer without its end stopped inside the unit it was writing. What is
  // there of it reads well and is missing its second half.
  const cut = truncated && !parsed.terminated ? parsed.lines.at(-1) : undefined;

  for (const line of parsed.lines) {
    const unit = wanted.get(line.unitId);

    // Level 4 — the exact id set.
    if (unit === undefined) {
      rejections.push({
        unitId: line.unitId, code: "unknown-id", detail: "this unit was not requested",
      });
      continue;
    }
    if ((seen.get(line.unitId) ?? 0) > 1) {
      if (!rejections.some((r) => r.code === "duplicate-id" && r.unitId === line.unitId)) {
        rejections.push({
          unitId: line.unitId, code: "duplicate-id", detail: "answered more than once",
        });
      }
      continue;
    }

    if (line === cut) {
      rejections.push({
        unitId: line.unitId, code: "cut-short", detail: "the answer ran out before the end of it",
      });
      continue;
    }

    // Level 3 — decoding.
    if (line.text === "") {
      rejections.push({ unitId: line.unitId, code: "empty-text", detail: "nothing came back" });
      continue;
    }
    if (MARKER_RESIDUE.test(line.text)) {
      rejections.push({
        unitId: line.unitId, code: "marker-residue", detail: "a protocol marker is inside the text",
      });
      continue;
    }

    // Level 5 — placeholders.
    const damage = placeholdersSurvived(unit.source, line.text);
    if (damage !== null) {
      rejections.push({ unitId: line.unitId, code: "placeholder-mismatch", detail: damage });
      continue;
    }

    // Level 6 — the language it came back in.
    const foreign = foreignScript(unit.source, line.text, targetLanguage);
    if (foreign !== null) {
      rejections.push({
        unitId: line.unitId,
        code: "wrong-script",
        detail: `answered in ${foreign}, which ${targetLanguage} is not written in`,
      });
      continue;
    }

    // Level 7 — a sentence that was never translated. Not asked of a line
    // already suspected of being code: that one is right to come back as it is.
    if (sourceLanguage !== null && unit.state !== "maybe-code"
      && leftInSource(unit.source, line.text, sourceLanguage, targetLanguage)) {
      rejections.push({
        unitId: line.unitId,
        code: "untranslated",
        detail: `came back in ${languageName(sourceLanguage)}, word for word:`
          + ` write it in ${languageName(targetLanguage)}`,
      });
      continue;
    }

    accepted.set(line.unitId, line.text);
  }

  // Level 8 — the right text in the right place. Read in the order of the
  // book, whatever the order of the answer.
  const doubtful = new Map<string, string>();
  const run = requested.filter((unit) => accepted.has(unit.id))
    .map(({ id, doc, source }) => ({ id, doc, source, text: accepted.get(id)! }));
  for (const [unitId, why] of misplaced(run, sourceLanguage, targetLanguage)) {
    doubtful.set(unitId, accepted.get(unitId)!);
    accepted.delete(unitId);
    rejections.push({ unitId, code: "misplaced", detail: DOUBTS[why] });
  }

  // Level 9 — the tense the book is told in.
  const told = run.filter((one) => accepted.has(one.id) && one.text !== one.source);
  for (const unitId of strayed(told, style.past, targetLanguage)) {
    doubtful.set(unitId, accepted.get(unitId)!);
    accepted.delete(unitId);
    const settled = styleChoices(targetLanguage).past.find((choice) => choice.value === style.past);
    rejections.push({
      unitId, code: "wrong-tense", detail: `not in the tense this book is told in. ${settled?.told ?? ""}`.trim(),
    });
  }

  // Level 4, the other direction: what was asked for and never came back.
  // A truncated answer explains its own gaps, and reporting them as missing
  // would drown the one fact that matters — that the budget ran out.
  if (!truncated) {
    for (const unit of requested) {
      if (!seen.has(unit.id)) {
        rejections.push({ unitId: unit.id, code: "missing-id", detail: "never came back" });
      }
    }
  }

  return { accepted, doubtful, rejections, truncated, names: parsed.names };
}
