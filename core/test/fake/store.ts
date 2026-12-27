import type { ProjectStore, RunEvent, StoredTranslation, UnitFilter } from "../../ports.ts";
import type { TranslationUnit, UnitState } from "../../epub/index.ts";
import type { TermEntry } from "../../glossary/types.ts";
import type { CandidateReport } from "../../analyze/candidates.ts";
import type { CodeIndex } from "../../analyze/code.ts";
import type { ObservedTerm } from "../../translate/observed.ts";
import type { BookStyle } from "../../translate/style-choices.ts";

/** What a test wants to observe about the double while it runs. */
export interface FakeStoreOptions {
  /** Called with the unit id on every write, once the write has landed. */
  onPutTranslation?: (unitId: string) => void;
}

/** A `ProjectStore` that keeps everything in memory, for tests that must not touch a database. */
export class FakeStore implements ProjectStore {
  readonly events: RunEvent[] = [];
  /** The style a run settled, once one has. */
  style: BookStyle | undefined;

  #units: TranslationUnit[];
  #translations = new Map<string, Map<string, StoredTranslation>>();
  #terms: TermEntry[] = [];
  #observed = new Map<string, Map<string, ObservedTerm>>();
  #candidateReports = new Map<string, CandidateReport>();
  #codeIndexes = new Map<string, CodeIndex>();
  #onPutTranslation?: (unitId: string) => void;

  constructor(units: TranslationUnit[] = [], options: FakeStoreOptions = {}) {
    this.#units = [...units];
    this.#onPutTranslation = options.onPutTranslation;
  }

  async units(filter?: UnitFilter): Promise<TranslationUnit[]> {
    return this.#units.filter((unit) =>
      (filter?.states === undefined || filter.states.includes(unit.state))
      && (filter?.doc === undefined || unit.doc === filter.doc));
  }

  async putUnitState(unitId: string, state: UnitState, reason?: string): Promise<void> {
    this.#units = this.#units.map((unit) =>
      unit.id === unitId ? { ...unit, state, ...(reason === undefined ? {} : { reason }) } : unit);
  }

  async translations(cacheKey: string): Promise<Map<string, StoredTranslation>> {
    return new Map(this.#translations.get(cacheKey) ?? []);
  }

  async putTranslation(translation: StoredTranslation): Promise<void> {
    const forKey = this.#translations.get(translation.cacheKey) ?? new Map<string, StoredTranslation>();
    forKey.set(translation.unitId, translation);
    this.#translations.set(translation.cacheKey, forKey);
    this.#onPutTranslation?.(translation.unitId);
  }

  async deleteTranslations(cacheKey: string, unitIds: string[]): Promise<void> {
    const forKey = this.#translations.get(cacheKey);
    if (forKey === undefined) return;
    for (const unitId of unitIds) forKey.delete(unitId);
  }

  async terms(): Promise<TermEntry[]> {
    return [...this.#terms];
  }

  /** Upsert by source: the same term written twice is one term, not two. */
  async putTerms(terms: TermEntry[]): Promise<void> {
    for (const term of terms) {
      const at = this.#terms.findIndex((held) => held.source === term.source);
      if (at === -1) this.#terms.push(term);
      else this.#terms[at] = term;
    }
  }

  async putStyle(style: BookStyle): Promise<void> {
    this.style = structuredClone(style);
  }

  async observed(cacheKey: string): Promise<ObservedTerm[]> {
    const held = this.#observed.get(cacheKey) ?? new Map<string, ObservedTerm>();
    return [...held.values()]
      .sort((a, b) => b.occurrences - a.occurrences || (a.source < b.source ? -1 : 1))
      .map((term) => structuredClone(term));
  }

  /** First write wins per source, exactly as the unique key decides in SQLite. */
  async putObserved(cacheKey: string, term: ObservedTerm): Promise<boolean> {
    const forKey = this.#observed.get(cacheKey) ?? new Map<string, ObservedTerm>();
    this.#observed.set(cacheKey, forKey);
    if (forKey.has(term.source)) return false;
    forKey.set(term.source, structuredClone(term));
    return true;
  }

  async candidateReport(cacheKey: string): Promise<CandidateReport | null> {
    const report = this.#candidateReports.get(cacheKey);
    return report === undefined ? null : structuredClone(report);
  }

  async putCandidateReport(cacheKey: string, report: CandidateReport): Promise<void> {
    this.#candidateReports.set(cacheKey, structuredClone(report));
  }

  async codeIndex(sourceHash: string): Promise<CodeIndex | null> {
    const index = this.#codeIndexes.get(sourceHash);
    return index === undefined ? null : structuredClone(index);
  }

  async commitCodeIndex(index: CodeIndex): Promise<void> {
    const held = new Set(this.#units.map((unit) => unit.id));
    const missing = [...index.marked, ...index.settled, ...index.freed].find((unitId) => !held.has(unitId));
    if (missing !== undefined) throw new Error(`unit not found: ${missing}`);

    for (const unitId of index.marked) {
      await this.putUnitState(unitId, "maybe-code", "model-code-suspected");
    }
    for (const unitId of index.settled) await this.putUnitState(unitId, "code", "code-line");
    for (const unitId of index.freed) {
      await this.putUnitState(unitId, "translate");
    }
    this.#codeIndexes.set(index.sourceHash, structuredClone(index));
    if (index.abstained > 0) {
      this.events.push({
        code: "code-index-abstained",
        severity: "degradation",
        payload: { batches: index.abstained },
      });
    }
  }

  async event(event: RunEvent): Promise<void> {
    this.events.push(event);
  }
}

/** A `FakeStore` built from what a test wants to observe rather than what it holds. */
export function fakeStore(options: FakeStoreOptions = {}): FakeStore {
  return new FakeStore([], options);
}
