import { isWork, type TranslationUnit } from "../epub/index.ts";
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
 * A unit is named once however many terms disagree in it: the caller
 * retranslates the unit, not the term, and a second entry would buy a second
 * call for the same work.
 */
export function disagreeing(input: DisagreementInput): Disagreement[] {
  const found: Disagreement[] = [];
  const named = new Set<string>();

  for (const unit of input.units) {
    if (!isWork(unit.state)) continue;
    const translation = input.written.get(unit.id);
    if (translation === undefined) continue;

    for (const term of input.observed) {
      if (!unit.source.includes(term.source)) continue;
      if (translation.includes(term.target)) continue;
      if (named.has(unit.id)) break;

      named.add(unit.id);
      found.push({ unitId: unit.id, source: term.source, expected: term.target });
      break;
    }
  }

  return found;
}
