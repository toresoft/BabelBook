import { isWork, type TranslationUnit } from "../epub/index.ts";
import { mentions, renders } from "./mentions.ts";
import type { ObservedTerm } from "./observed.ts";

export interface Disagreement {
  unitId: string;
  /** The term whose rendering disagrees; the first one found, for the report. */
  source: string;
  /** The rendering the registry settled on. */
  expected: string;
}

export interface DisagreementInput {
  /** The registry as it stands at the end of the run. */
  observed: ObservedTerm[];
  units: TranslationUnit[];
  /** Unit id to the translation already stored for it. */
  written: Map<string, string>;
}

/**
 * The units already written that contradict the registry the run settled on.
 *
 * Only the observed renderings, never the merged term set. The project says a
 * glossary `prefer` may legitimately go unmet — "grammar and rhythm push back"
 * — and that `measureAdherence` is a measure, not a gate. Reconciling on every
 * violation would retranslate units for deviations somebody already chose to
 * tolerate, and would turn an instrument built not to be a gate into one.
 *
 * A rendering the system imposed on itself is the opposite case: a disagreement
 * there is nobody's decision, only the order the chunks happened to run in.
 *
 * The common nouns are not looked at: which units they undo was counted when
 * they were settled, and a sentence without the word is not one of those.
 *
 * A unit is named once however many terms disagree in it: the caller
 * retranslates the unit, not the term, and a second entry would buy a second
 * call for the same work.
 */
export function disagreeing(input: DisagreementInput): Disagreement[] {
  const found: Disagreement[] = [];

  for (const unit of input.units) {
    if (!isWork(unit.state)) continue;
    const translation = input.written.get(unit.id);
    if (translation === undefined) continue;

    for (const term of input.observed) {
      if (term.noun === true || !mentions(unit.source, term.source)) continue;
      if (renders(translation, term.target)) continue;

      found.push({ unitId: unit.id, source: term.source, expected: term.target });
      break;
    }
  }

  return found;
}

/** One translated unit, as a count of the book's agreement sees it. */
export interface ConsistencyPair {
  source: string;
  text: string;
}

/**
 * How much of the book agreed with the registry, counted per (unit, term).
 *
 * The same walk `disagreeing` makes, without the early exits: that function
 * names the units to cure, this one numbers the disease first. The count only
 * means anything before the cure — a retranslated book agrees by construction
 * — so the caller takes it before it retranslates and carries it on the
 * reconciling event, where the report reads it back.
 */
export function consistencyOf(
  observed: Array<Pick<ObservedTerm, "source" | "target">>,
  pairs: ConsistencyPair[],
): { checked: number; agreed: number } {
  let checked = 0;
  let agreed = 0;

  for (const pair of pairs) {
    for (const term of observed) {
      if (!mentions(pair.source, term.source)) continue;
      checked++;
      if (renders(pair.text, term.target)) agreed++;
    }
  }

  return { checked, agreed };
}
