import { extractCandidates } from "../../../core/analyze/candidates.ts";
import { indexCodeBlocks } from "../../../core/analyze/code.ts";
import { isWork, type TranslationUnit } from "../../../core/epub/index.ts";
import { PAUSES_ON } from "../../../core/errors.ts";
import { nullSink, type LlmBackend, type LogSink, type ProjectStore } from "../../../core/ports.ts";
import { negotiatingBackend } from "../../../core/translate/negotiate.ts";
import { consistencyOf, disagreeing } from "../../../core/translate/reconcile.ts";
import { occurrences } from "../../../core/translate/observed.ts";
import { retryingBackend } from "../../../core/translate/retry.ts";
import { astray, settleSplits, splitRenderings } from "../../../core/translate/splits.ts";
import { translateUnits } from "../../../core/translate/engine.ts";
import { decideStyle } from "../../../core/translate/style.ts";
import { undecided, type BookStyle } from "../../../core/translate/style-choices.ts";
import { countingBackend, type Usage } from "../../../core/translate/usage.ts";
import {
  createProjectActor, projectMachine,
} from "../../../core/workflow/project.machine.ts";
import { createActor } from "xstate";
import { classifyProviderError } from "../../engine/backends/classify.ts";
import type { EngineRunner } from "../../engine/main.ts";
import type { EngineMessage, RunConfig, RunSummary } from "../../shared/run.ts";
import { candidatesKey } from "./candidates-key.ts";
import { codeIndexKey } from "./code-index-key.ts";

export type { RunConfig, RunSummary } from "../../shared/run.ts";

export interface RunProjectDeps {
  store: ProjectStore;
  backend: LlmBackend;
  config: RunConfig;
  machineSnapshot?: unknown;
  emit(message: EngineMessage): void;
  signal: AbortSignal;
  /** The run's chronicle. Silent by default: an observation must not fail a run. */
  log?: LogSink;
  /** Injected so the tests do not wait out a real backoff. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function summaryBeforeTranslation(
  units: TranslationUnit[],
  held: Awaited<ReturnType<ProjectStore["translations"]>>,
  spent: Usage,
): RunSummary {
  const notTranslated: Record<string, number> = {};
  for (const unit of units) {
    if (isWork(unit.state)) continue;
    notTranslated[unit.state] = (notTranslated[unit.state] ?? 0) + 1;
  }
  const translations = [...held.values()];
  const fellBack = translations.filter((translation) => translation.outcome === "fell-back");
  return {
    units: {
      total: units.length,
      // A fallback is held in the same table as a translation and is not one:
      // it is the source text, kept so the book can still be composed. The
      // engine will ask for it again, so counting it here would report as
      // finished exactly the work that is still outstanding.
      translated: translations.length - fellBack.length,
      fellBack: fellBack.length,
      identical: translations.filter((translation) => translation.outcome === "identical").length,
    },
    notTranslated,
    tokensIn: spent.tokensIn,
    tokensOut: spent.tokensOut,
    reasoningTokens: spent.reasoningTokens,
  };
}

async function stoppedSummary(store: ProjectStore, config: RunConfig, spent: Usage): Promise<RunSummary> {
  const units = await store.units();
  return summaryBeforeTranslation(units, await store.translations(config.cacheKey), spent);
}

/**
 * The style every request of this run will carry.
 *
 * What the reader left open is asked of the model once, before the first page
 * and never after it: a book half written in one voice is not improved by
 * settling another for the rest. The answer is written on the project, so a
 * resume finds it and the reader can see it and change it.
 *
 * The book can do without. A question the model will not answer leaves things
 * as they were before this existed, and only a failure that would stop the
 * next request as well — a key, a credit, a pause — is allowed to stop here.
 */
async function settleStyle(input: {
  store: ProjectStore; backend: LlmBackend; config: RunConfig; signal: AbortSignal; log: LogSink;
}): Promise<BookStyle> {
  const { store, config, signal, log } = input;
  const style = config.style ?? {};
  const open = undecided(style, config.targetLanguage);
  if (config.onlyMissing === true || open.length === 0) return style;
  if ((await store.translations(config.cacheKey)).size > 0) return style;

  let decided: BookStyle;
  try {
    decided = await decideStyle({
      units: await store.units(),
      style,
      sourceLanguage: config.sourceLanguage,
      targetLanguage: config.targetLanguage,
      ...(config.description === undefined ? {} : { description: config.description }),
      backend: input.backend,
      signal,
    });
  } catch (error) {
    if (signal.aborted || PAUSES_ON[classifyProviderError(error).fault]) throw error;
    log.record({ level: "warn", code: "style-open", detail: { fields: open.join() } });
    return style;
  }

  if (undecided(decided, config.targetLanguage).length === open.length) {
    log.record({ level: "warn", code: "style-open", detail: { fields: open.join() } });
    return style;
  }
  await store.putStyle(decided);
  await store.event({ code: "style-decided", severity: "info", payload: { ...decided } });
  return decided;
}

/**
 * How much of a book may be translated again over its common nouns.
 *
 * What is agreed to before starting is the price of a book. The names have no
 * such line because there are few of them and a wrong one is a mistake; a noun
 * called two ways is a blemish, and is worth so much and no more.
 */
const NOUNS_MAX_SHARE = 0.1;

/**
 * Settles the common nouns the finished book renders in more ways than one,
 * and says which units that undoes.
 *
 * Once for a book: one that already has nouns settled was interrupted while
 * they were being put right, and what was missing has just been translated
 * with them. Asking again would be a second round, at a price nobody was told.
 *
 * It is the last thing asked of a book that is already whole, so it follows
 * the rule of the style: only what would stop any other request stops it here.
 */
async function settleNouns(input: {
  store: ProjectStore; backend: LlmBackend; config: RunConfig; units: TranslationUnit[];
  signal: AbortSignal; log: LogSink;
}): Promise<string[]> {
  const { store, config, signal, log } = input;
  const observed = await store.observed(config.cacheKey);
  if (observed.some((term) => term.noun === true)) return [];

  const held = await store.translations(config.cacheKey);
  const written = input.units.flatMap((unit) => {
    const stored = held.get(unit.id);
    return isWork(unit.state) && stored?.outcome === "translated"
      ? [{ id: unit.id, source: unit.source, text: stored.text }] : [];
  });
  const splits = splitRenderings({
    units: written,
    sourceLanguage: config.sourceLanguage,
    targetLanguage: config.targetLanguage,
    known: [...await store.terms(), ...observed].map((term) => term.source),
  });
  if (splits.length === 0) return [];

  let settled: Map<string, string>;
  try {
    settled = await settleSplits({
      splits,
      sources: new Map(written.map((unit) => [unit.id, unit.source])),
      sourceLanguage: config.sourceLanguage,
      targetLanguage: config.targetLanguage,
      backend: input.backend,
      signal,
    });
  } catch (error) {
    if (signal.aborted || PAUSES_ON[classifyProviderError(error).fault]) throw error;
    log.record({ level: "warn", code: "nouns-open", detail: { nouns: splits.length } });
    return [];
  }

  const texts = new Map(written.map((unit) => [unit.id, unit.text]));
  const redo = new Set<string>();
  const terms: Array<{ source: string; target: string; units: number }> = [];
  const left: string[] = [];
  for (const split of splits) {
    const target = settled.get(split.source);
    if (target === undefined) continue;
    const undone = astray(split, target, config.targetLanguage, texts);
    const more = undone.filter((id) => !redo.has(id));
    if (undone.length === 0) continue;
    if (redo.size + more.length > written.length * NOUNS_MAX_SHARE) {
      left.push(split.source);
      continue;
    }
    for (const id of more) redo.add(id);
    const agreeing = split.renderings.flatMap((rendering) => rendering.units).find((id) => !undone.includes(id));
    await store.putObserved(config.cacheKey, {
      source: split.source, target, unitId: agreeing ?? undone[0]!,
      occurrences: occurrences(input.units, split.source), noun: true,
    });
    terms.push({ source: split.source, target, units: undone.length });
  }

  if (left.length > 0) log.record({ level: "info", code: "nouns-left", detail: { nouns: left.join(", ") } });
  if (terms.length > 0) {
    await store.event({ code: "nouns-settled", severity: "info", payload: { units: redo.size, terms } });
  }
  return [...redo];
}

/**
 * Executes model-backed phases in the utility process.
 *
 * This module deliberately depends only on ProjectStore. Snapshot persistence
 * lives in `machine-host.ts`, on the main side of the store/process boundary.
 * The final `compose` phase message hands over to the main process, which owns
 * the composer: this function never claims COMPOSED. It returns the summary,
 * and the summary is the only record of what the run spent — dropping it makes
 * every report say the book cost nothing.
 */
export async function runProject(deps: RunProjectDeps): Promise<RunSummary> {
  const { config, emit, signal, store } = deps;
  const about = config.description === undefined ? {} : { description: config.description };
  signal.throwIfAborted();

  // The run's first phase has a name, and says it before the first model is
  // asked. Without it the screen's first word is `candidates` — the second of
  // the six phases a run declares — and a bar counting them opens already
  // filled, on a run that has done nothing yet.
  emit({ type: "phase", phase: "analyze" });

  const log = deps.log ?? nullSink;
  // A wait that a pause can cut short. Without the listener, stopping a run
  // during a sixty-second backoff would take sixty seconds to be felt.
  const sleep = deps.sleep ?? ((ms: number, signal?: AbortSignal) => new Promise<void>((resume, refuse) => {
    const stop = (): void => {
      clearTimeout(timer);
      refuse(signal?.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resume();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  }));

  const spent: Usage = { tokensIn: 0, tokensOut: 0, reasoningTokens: 0 };
  // Counting innermost, retrying outermost: the counter must see the calls the
  // provider actually answered, and the three phases that speak to a model
  // inherit the retry without any of them having to remember it.
  // Counting innermost, retrying around it, negotiating outermost: the counter
  // must see the calls the provider actually answered, the three phases that
  // speak to a model inherit the retry without remembering it, and the layer
  // that can stop claiming a shape has to be the one whose `structured` the
  // engine reads — the decorators below it copy that answer once, at the
  // moment they are built, and would freeze it at the refused claim.
  const backend = negotiatingBackend(
    retryingBackend(
      countingBackend(deps.backend, (total) => {
        spent.tokensIn = total.tokensIn;
        spent.tokensOut = total.tokensOut;
        spent.reasoningTokens = total.reasoningTokens;
        emit({ type: "usage", ...total });
      }),
      { classify: classifyProviderError, log, sleep },
    ),
    {
      classify: classifyProviderError,
      log,
      onDowngrade: () => emit({ type: "capability", name: "structuredOutput", supported: false }),
    },
  );

  const actor = deps.machineSnapshot === undefined
    ? createProjectActor({
      hasLanguage: true,
      hasApprovedTerms: (await store.terms()).length > 0,
      autoAcceptTerms: config.autoAcceptTerms,
      autoAcceptExclusions: config.autoAcceptExclusions,
    }).start()
    : createActor(projectMachine, { snapshot: deps.machineSnapshot as never }).start();

  if (actor.getSnapshot().value === "ready") actor.send({ type: "START" });
  if (actor.getSnapshot().value === "waiting-terms") {
    emit({ type: "gate", gate: "terms" });
    return stoppedSummary(store, config, spent);
  }
  if (actor.getSnapshot().value === "waiting-code") {
    emit({ type: "gate", gate: "code" });
    return stoppedSummary(store, config, spent);
  }
  if (actor.getSnapshot().value === "composing") {
    emit({ type: "phase", phase: "compose" });
    return stoppedSummary(store, config, spent);
  }
  if (actor.getSnapshot().value !== "running") {
    throw new Error(`RUN_STATE_${String(actor.getSnapshot().value).toUpperCase()}`);
  }

  const style = await settleStyle({ store, backend, config, signal, log });

  if (!actor.getSnapshot().context.hasApprovedTerms) {
    emit({ type: "phase", phase: "candidates" });
    const termsKey = candidatesKey(config.cacheKey);
    let report = await store.candidateReport(termsKey);
    if (report === null) {
      const unitsBeforeTerms = await store.units();
      report = await extractCandidates({
        units: unitsBeforeTerms,
        backend,
        sourceLanguage: config.sourceLanguage,
        targetLanguage: config.targetLanguage,
        ...about,
        progress: { report: (p) => emit({ type: "progress", phase: p.phase, done: p.done, total: p.total }) },
        signal,
        log,
      });
      await store.putCandidateReport(termsKey, report);
    }
    if (config.autoAcceptTerms && report.candidates.length > 0) {
      await store.putTerms(report.candidates.map((candidate) => ({
        source: candidate.source,
        ...(candidate.target === undefined ? {} : { target: candidate.target }),
        rule: candidate.rule,
        origin: candidate.origin,
        ...(candidate.sense === undefined ? {} : { sense: candidate.sense }),
        ...(candidate.note === undefined ? {} : { note: candidate.note }),
      })));
    }
    signal.throwIfAborted();
    actor.send({ type: "TERMS_READY" });
    emit({ type: "transition", event: "TERMS_READY" });
    if (actor.getSnapshot().value === "waiting-terms") {
      emit({ type: "gate", gate: "terms" });
      return stoppedSummary(store, config, spent);
    }
  }

  if (!actor.getSnapshot().context.hasReviewedExclusions) {
    emit({ type: "phase", phase: "code-index" });
    const indexKey = codeIndexKey(config.cacheKey);
    let code = await store.codeIndex(indexKey);
    if (code === null) {
      const unitsBeforeCode = await store.units();
      code = await indexCodeBlocks({
        units: unitsBeforeCode,
        backend,
        sourceHash: indexKey,
        concurrency: config.concurrency,
        progress: { report: (p) => emit({ type: "progress", phase: p.phase, done: p.done, total: p.total }) },
        signal,
        log,
      });
      await store.commitCodeIndex(code);
    }
    signal.throwIfAborted();
    actor.send({ type: "CODE_INDEXED" });
    emit({ type: "transition", event: "CODE_INDEXED" });
    if (actor.getSnapshot().value === "waiting-code") {
      emit({ type: "gate", gate: "code" });
      return stoppedSummary(store, config, spent);
    }
  }

  emit({ type: "phase", phase: "translate" });
  const units = await store.units();
  const summary = await translateUnits({
    units,
    store,
    backend,
    cacheKey: config.cacheKey,
    sourceLanguage: config.sourceLanguage,
    targetLanguage: config.targetLanguage,
    ...about,
    style,
    concurrency: config.concurrency,
    contextWindowTokens: config.contextWindowTokens ?? null,
    signal,
    log,
    progress: {
      report(progress): void {
        emit({ type: "progress", phase: progress.phase, done: progress.done, total: progress.total });
      },
    },
  });

  // The phase runs on every pass, even when it retranslates nothing: the check
  // is a read of the registry, and a phase that only appears when it spends is
  // a phase the screen cannot distinguish from a stall. It stands before the
  // `TRANSLATED` transition on purpose — after it the machine is `composing`,
  // and a retranslation that stopped would have to be paused as composition.
  emit({ type: "phase", phase: "reconcile" });
  // Not in a book that is only being completed. It had its one round when it
  // was first translated, and a second would spend past what was agreed to —
  // starting with the units of a changed term, because the registry still
  // remembers the rendering the reader has just overruled.
  if (config.onlyMissing !== true) await reconcile({
    store,
    cacheKey: config.cacheKey,
    units,
    nouns: await settleNouns({ store, backend, config, units, signal, log }),
    // `translateUnits` needs no notion of a reconciliation: resuming means
    // working out what is missing, and a unit with no stored translation is
    // simply work. The rows have to go first — the held set is what tells the
    // engine a unit is done — and the subset it reports counts only itself,
    // so its progress is kept off the book's own bar rather than shown as
    // "done past the total".
    retranslate: async (unitIds) => {
      const before = await store.translations(config.cacheKey);
      await store.deleteTranslations(config.cacheKey, unitIds);
      const redo = new Set(unitIds);
      await translateUnits({
        units: units.filter((unit) => redo.has(unit.id)),
        store,
        backend,
        cacheKey: config.cacheKey,
        sourceLanguage: config.sourceLanguage,
        targetLanguage: config.targetLanguage,
        ...about,
        style,
        concurrency: config.concurrency,
        contextWindowTokens: config.contextWindowTokens ?? null,
        signal,
        log,
        progress: { report(): void {} },
      });
      // A word that disagrees is a smaller fault than a paragraph in the
      // original: where the new translation never came, the old one returns.
      const after = await store.translations(config.cacheKey);
      for (const unitId of unitIds) {
        const held = before.get(unitId);
        if (held !== undefined && after.get(unitId)?.outcome === "fell-back") await store.putTranslation(held);
      }
      return unitIds;
    },
  });

  actor.send({ type: "TRANSLATED" });
  emit({ type: "transition", event: "TRANSLATED" });
  emit({ type: "phase", phase: "compose" });
  // The run's totals, not the translation phase's own: candidates and
  // code-index spent tokens too, and the summary is the only record of what
  // the whole run cost.
  return { ...summary, tokensIn: spent.tokensIn, tokensOut: spent.tokensOut, reasoningTokens: spent.reasoningTokens };
}

export interface ReconcileInput {
  store: ProjectStore;
  cacheKey: string;
  units: TranslationUnit[];
  /** The units undone by the common nouns just settled, which go in the same round. */
  nouns?: string[];
  /** Deletes the stored translations and runs them again; returns what it redid. */
  retranslate: (unitIds: string[]) => Promise<string[]>;
}

/**
 * One pass over the book, once the registry has stopped moving.
 *
 * A causal registry only knows what has already happened: a rendering that
 * settles at chapter 30 leaves chapters 1 to 29 written without it, and that
 * is half the book. This is the point where the whole of it is in view.
 *
 * One round, and only one. The retranslation can declare names of its own —
 * they are recorded, and they do not start a second pass. Without that line
 * the cost is not knowable before the run begins, which is the property that
 * makes it impossible to promise a price.
 */
export async function reconcile(input: ReconcileInput): Promise<string[]> {
  const observed = await input.store.observed(input.cacheKey);
  if (observed.length === 0) return [];

  const held = await input.store.translations(input.cacheKey);
  const written = new Map(
    [...held.values()]
      .filter((stored) => stored.outcome !== "fell-back")
      .map((stored) => [stored.unitId, stored.text] as const),
  );

  const found = disagreeing({ observed, units: input.units, written });
  const redo = [...new Set([...found.map((one) => one.unitId), ...input.nouns ?? []])];
  if (redo.length === 0) return [];

  // Counted here, before the pass touches anything, and carried on the event
  // below: the retranslation this pass performs makes the table agree by
  // construction, so a report that read the live book afterwards would
  // measure the cure instead of the problem. The pairs are the work units
  // that hold a translation, counted the way `disagreeing` walks them.
  const consistency = consistencyOf(
    observed,
    input.units.flatMap((unit) => {
      if (!isWork(unit.state)) return [];
      const text = written.get(unit.id);
      return text === undefined ? [] : [{ source: unit.source, text }];
    }),
  );

  await input.store.event({
    code: "reconciling",
    severity: "info",
    payload: {
      units: redo.length,
      terms: [...new Set(found.map((one) => one.source))],
      consistency,
    },
  });

  return input.retranslate(redo);
}

/** Narrow production adapter the runtime registers. */
export function makeEngineRunner(deps: { backend: LlmBackend }): EngineRunner {
  return async (input) => {
    const summary = await runProject({
      store: input.store,
      backend: deps.backend,
      config: input.config,
      ...(input.machineSnapshot === undefined ? {} : { machineSnapshot: input.machineSnapshot }),
      emit: input.emit,
      signal: input.signal,
    });

    // The engine's last word, and the only place the token counts exist. It
    // says the engine is finished, not that the book is: composition belongs
    // to the main process, and the reader is told when the file is on disk.
    input.emit({ type: "done", summary });
  };
}
