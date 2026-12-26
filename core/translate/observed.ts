import { isWork, type TranslationUnit } from "../epub/index.ts";
import type { TermEntry } from "../glossary/index.ts";
import { countMentions, mentions, renders } from "./mentions.ts";
import { foreignScript } from "./script.ts";

/**
 * A rendering the model says it chose, and what it takes to believe it.
 *
 * The declaration costs nothing — it rides in the answer already being paid
 * for — which is what separates this from the memory systems that keep an
 * auxiliary model busy maintaining themselves. What it buys has to be earned
 * back here instead: a claim about a rendering is worth recording only when
 * both halves of it are visible in text we already hold.
 */
export interface Declaration {
  source: string;
  target: string;
}

export interface ObservedTerm {
  source: string;
  target: string;
  /** The unit whose translation first declared it, for the report. */
  unitId: string;
  /** How many work units of the book contain the source term. */
  occurrences: number;
}

/** The observed block's share of the scaffolding budget, in characters. */
export const OBSERVED_MAX_CHARS = 400;
/** So that one verbose entry cannot be the whole block. */
export const OBSERVED_MAX_TERMS = 6;
/**
 * A term the book contains once cannot be rendered inconsistently: there is no
 * second place to disagree with. Recording it spends budget on a risk that
 * does not exist.
 */
export const OBSERVED_MIN_OCCURRENCES = 2;

/** How many work units contain the term, counted the way `candidates.ts` counts. */
export function occurrences(units: TranslationUnit[], source: string): number {
  return units
    .filter((unit) => isWork(unit.state))
    .reduce((total, unit) => total + countMentions(unit.source, source), 0);
}

export interface ObserveInput {
  declaration: Declaration;
  /** The unit whose translation declared it. */
  unit: TranslationUnit;
  /** That unit's translation, as it will be stored. */
  translation: string;
  targetLanguage: string;
  /** Every unit of the book, for the occurrence count. */
  units: TranslationUnit[];
}

/**
 * The declaration as a fact, or nothing.
 *
 * Three refusals, and each one names a way a declaration can be about
 * something that did not happen. A rendering absent from the translation, or a
 * source absent from the unit, is a claim contradicted by the text beside it.
 * A rendering in the wrong script is the failure `candidates.ts` documents:
 * unchecked, it travels into every later chunk as an instruction, and that is
 * where the ideograms came from.
 */
export function observe(input: ObserveInput): ObservedTerm | null {
  const { source, target } = input.declaration;
  if (source === "" || target === "") return null;
  if (!mentions(input.unit.source, source)) return null;
  if (!renders(input.translation, target)) return null;
  if (foreignScript(source, target, input.targetLanguage, { minLetters: 1 }) !== null) {
    return null;
  }

  const counted = occurrences(input.units, source);
  if (counted < OBSERVED_MIN_OCCURRENCES) return null;

  return { source, target, unitId: input.unit.id, occurrences: counted };
}

/** How a line of `preamble` will read, so the budget is spent on what is sent. */
function width(term: ObservedTerm): number {
  return `- ${term.source}: rendered as "${term.target}" elsewhere in this book`.length;
}

/**
 * The observed terms a chunk may carry: only what it contains, ordered by how
 * much of the book they hold together, and cut at the budget.
 *
 * Ordering matters twice. A name that appears eighty times binds more of the
 * book than one that appears three, so it is the one to spend the budget on.
 * And the tail of a long list is what a model omits first — cutting it costs
 * least exactly where it costs least.
 *
 * They are `prefer` and never `must`: this is a machine's first guess, and
 * `measureAdherence` counts a broken `must` as a defect. A guess must not be
 * able to create defects. They carry no `note` either — the field exists for a
 * person to say which sense a rule is about, and a guess has nothing to say.
 */
export function observedForChunk(
  observed: ObservedTerm[],
  units: TranslationUnit[],
): TermEntry[] {
  const text = units.map((unit) => unit.source).join("\n");
  const present = observed
    .filter((term) => mentions(text, term.source))
    .sort((a, b) => b.occurrences - a.occurrences);

  const kept: TermEntry[] = [];
  let chars = 0;

  for (const term of present) {
    if (kept.length >= OBSERVED_MAX_TERMS) break;
    if (chars + width(term) > OBSERVED_MAX_CHARS) break;
    chars += width(term);
    kept.push({
      source: term.source, target: term.target, rule: "prefer", origin: "observed",
    });
  }

  return kept;
}
