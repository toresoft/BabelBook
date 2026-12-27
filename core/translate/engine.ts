import { nullSink, type LlmBackend, type LlmResult, type LogSink, type ProgressSink, type ProjectStore } from "../ports.ts";
import type { TermEntry } from "../glossary/index.ts";
import type { TranslationUnit, UnitState } from "../epub/index.ts";
import { isWork } from "../epub/index.ts";
import { charsBudgetFor, planChunks, type Chunk } from "./plan.ts";
import { observe, observedForChunk, type Declaration } from "./observed.ts";
import type { BookStyle } from "./style-choices.ts";
import { mergeTerms, termsForChunk } from "./terms.ts";
import { validate, type Rejection, type RejectionCode } from "./validate.ts";
import { buildSchemaSystem } from "./instructions.ts";
import { buildSchemaPayload, TRANSLATION_SCHEMA } from "./schema.ts";
import { buildPayload, buildSystem } from "./wire.ts";

/**
 * What the last attempt came back as, for the units it failed to translate.
 *
 * `exhausted` names two different failures and distinguishes neither: an
 * answer with no structure at all, and one the output budget cut short. Both
 * leave the rejection list without an entry per unit, so both arrive under the
 * same word — and a run that fell back on every unit says only that, which is
 * the point at which reading the code replaces reading the record.
 *
 * These three fields separate them. `reasoningTokens` is the one that names
 * the cause a provider never states: output paid for and spent before the
 * format began.
 */
export interface AnswerDiagnosis {
  finishReason: LlmResult["finishReason"];
  reasoningTokens: number;
  /** The opening of the answer — enough to recognise its shape, not to reprint it. */
  excerpt: string;
}

export interface ChunkOutcome {
  translated: Map<string, string>;
  fellBack: Array<{ unitId: string; reason: RejectionCode | "exhausted" }>;
  attempts: number;
  tokensIn: number;
  tokensOut: number;
  /** Absent only when no call was made, which is to say when nothing was asked. */
  lastAnswer?: AnswerDiagnosis;
  /**
   * The renderings the answers declared, as they arrived.
   *
   * Unverified on purpose: `translateChunk` does not know the book, and the
   * count of a term across it is what decides whether a declaration is worth
   * keeping. The caller has the units and does the judging.
   */
  names: Declaration[];
}

export interface ChunkInput {
  chunk: Chunk;
  terms: TermEntry[];
  backend: LlmBackend;
  maxAttempts?: number;
  signal?: AbortSignal;
  /** The run's chronicle, when there is one to write to. */
  log?: LogSink;
}

const DEFAULT_ATTEMPTS = 3;
/** Enough of an answer to tell a refusal from a preamble from an empty string. */
const EXCERPT_CHARS = 200;

/**
 * What the last attempt got wrong, in words the next one can act on.
 *
 * A retry that resends the same request unchanged is hoping for a luckier
 * sample, and pays full price for the hope. Naming the fault costs a few
 * tokens and changes the question.
 */
function diagnose(rejections: Rejection[]): string[] {
  if (rejections.length === 0) return [];
  return [
    "",
    "Your previous answer was rejected for these units. Fix exactly this:",
    ...rejections
      .filter((rejection) => rejection.unitId !== null)
      .map((rejection) => `- ${rejection.unitId}: ${rejection.code} — ${rejection.detail}`),
  ];
}

/**
 * One chunk, from the request to the units that survived it.
 *
 * The retry keeps what was valid and resends only what was not, with the
 * diagnosis attached. The budget is linear — three attempts, then the
 * stragglers fall back to source — because an engine that retries until it
 * succeeds spends money nobody sees until the bill arrives.
 *
 * Truncation needs no special case: the next attempt asks only for what is
 * still missing, which is a smaller request by construction. That is the
 * split, and it costs no extra code.
 */
export async function translateChunk(input: ChunkInput): Promise<ChunkOutcome> {
  const maxAttempts = input.maxAttempts ?? DEFAULT_ATTEMPTS;
  const log = input.log ?? nullSink;
  const translated = new Map<string, string>();

  let pending = input.chunk.units;
  let rejections: Rejection[] = [];
  const doubtful = new Map<string, string>();
  let attempts = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let lastAnswer: AnswerDiagnosis | undefined;
  const names: Declaration[] = [];

  while (pending.length > 0 && attempts < maxAttempts) {
    input.signal?.throwIfAborted();
    attempts++;

    const request = {
      units: pending,
      context: input.chunk.context,
      terms: termsForChunk(input.terms, pending),
    };
    // Two contracts, one difference: whether the provider imposes the shape or
    // the words have to ask for it. Everything below — the levels, the retry,
    // the diagnosis — is the same either way.
    const structured = input.backend.structured === true;
    const prompt = [
      structured ? buildSchemaPayload(request) : buildPayload(request),
      ...diagnose(rejections),
    ].join("\n");

    let result: LlmResult;
    try {
      result = await input.backend.call({
        prompt,
        system: structured ? buildSchemaSystem(request) : buildSystem(request),
        ...(structured ? { schema: TRANSLATION_SCHEMA } : {}),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
    } catch (error) {
      // The one failure that says nothing about this chunk: the endpoint
      // cannot be asked to impose a shape at all. `negotiatingBackend` has
      // already dropped the claim, so the next turn of this loop builds the
      // same request under the other contract — the words that ask for the
      // shape instead of a schema that imposes it.
      //
      // It costs no attempt, because no translation was attempted: charging
      // one would spend a third of a chunk's budget learning a fact about the
      // endpoint rather than about the book.
      if (structured && input.backend.structured !== true) {
        attempts--;
        continue;
      }
      throw error;
    }
    tokensIn += result.tokensIn;
    tokensOut += result.tokensOut;
    lastAnswer = {
      finishReason: result.finishReason,
      reasoningTokens: result.reasoningTokens,
      excerpt: result.text.slice(0, EXCERPT_CHARS),
    };

    const validation = validate(
      result.text, pending, result.finishReason, input.chunk.context.targetLanguage,
      structured ? "schema" : "text", input.chunk.context.sourceLanguage, input.chunk.context.style,
    );
    for (const [unitId, text] of validation.accepted) translated.set(unitId, text);
    names.push(...validation.names);

    // Visible at the first rejection instead of at the third. The engine has
    // always built this diagnosis and only ever kept it for `unit-fell-back`,
    // which is to say for the moment when it is already too late.
    for (const rejection of validation.rejections) {
      log.record({
        level: "debug",
        code: "unit-rejected",
        detail: {
          attempt: attempts,
          ...(rejection.unitId === null ? {} : { unitId: rejection.unitId }),
          reason: rejection.code,
          finishReason: result.finishReason,
          reasoningTokens: result.reasoningTokens,
          excerpt: result.text.slice(0, EXCERPT_CHARS),
        },
      });
    }

    rejections = validation.rejections;
    for (const [unitId, text] of validation.doubtful) doubtful.set(unitId, text);
    pending = pending.filter((unit) => !translated.has(unit.id));
  }

  // Asked every time it could be and never answered better: a text we only
  // doubted is the translation, the last of them if there were several. The
  // book is looked over again when it is finished, and whoever reads it is
  // told which paragraphs these are.
  for (const [unitId, text] of doubtful) if (!translated.has(unitId)) translated.set(unitId, text);
  pending = pending.filter((unit) => !translated.has(unit.id));

  const reasonFor = (unitId: string) =>
    rejections.find((rejection) => rejection.unitId === unitId)?.code ?? "exhausted";

  return {
    translated,
    fellBack: pending.map((unit) => ({ unitId: unit.id, reason: reasonFor(unit.id) })),
    attempts,
    tokensIn,
    tokensOut,
    ...(lastAnswer === undefined ? {} : { lastAnswer }),
    names,
  };
}

export interface RunSummary {
  units: { total: number; translated: number; fellBack: number; identical: number };
  /** The units nobody translates, by the state that says why. */
  notTranslated: Record<string, number>;
  tokensIn: number;
  tokensOut: number;
}

export interface RunInput {
  units: TranslationUnit[];
  store: ProjectStore;
  backend: LlmBackend;
  progress: ProgressSink;
  cacheKey: string;
  sourceLanguage: string;
  targetLanguage: string;
  bookSummary?: string;
  description?: string;
  style?: BookStyle;
  concurrency?: number;
  /**
   * The model's context window in tokens, when it is known. It can only
   * shrink the chunks: the default budget is also quality's ceiling.
   */
  contextWindowTokens?: number | null;
  signal?: AbortSignal;
  /** The run's chronicle, when there is one to write to. */
  log?: LogSink;
}

/**
 * Runs `worker` over `items`, `limit` at a time, in order — and stops when one
 * of them fails.
 *
 * `Promise.all` alone rejects on the first throw and leaves the other workers
 * running: they keep taking chunks off the queue and keep writing, on a run
 * the caller has already declared over. `allSettled` is what makes the
 * rejection mean the work has actually stopped, and the shared controller is
 * what makes it stop soon rather than at the end of the queue.
 */
async function inParallel<T>(
  items: T[],
  limit: number,
  worker: (item: T, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const queue = [...items];
  const stop = new AbortController();
  const failures: unknown[] = [];

  const running = Array.from(
    { length: Math.max(1, Math.min(limit, queue.length)) },
    async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        if (stop.signal.aborted) return;
        try {
          await worker(next, stop.signal);
        } catch (error) {
          failures.push(error);
          stop.abort();
          return;
        }
      }
    },
  );

  await Promise.allSettled(running);

  // A cancellation is what the other workers report once the first failure has
  // aborted them; the first real failure is the one worth telling.
  const real = failures.find((error) => (error as { name?: string }).name !== "AbortError");
  if (real !== undefined) throw real;
  if (failures.length > 0) throw failures[0];
}

/**
 * The whole book, one chunk at a time.
 *
 * Every confirmed unit is written before the next chunk starts. That is what
 * makes a pause free: stopping loses nothing, and resuming means working out
 * what is missing rather than remembering where we were.
 */
export async function translateUnits(input: RunInput): Promise<RunSummary> {
  const log = input.log ?? nullSink;
  const terms = await input.store.terms();
  const held = await input.store.translations(input.cacheKey);

  // A fallback is not work: it is the source text stored under another name,
  // because three attempts failed. Counting it as done is how a run stops
  // asking — the paragraph stays in the original language for ever, the
  // retry budget meant to rescue it is never spent, and the progress bar
  // reports the failure as if it were a page translated.
  const settled = [...held.values()].filter((stored) => stored.outcome !== "fell-back");
  const done = new Set(settled.map((stored) => stored.unitId));

  const chunks = planChunks({
    units: input.units,
    sourceLanguage: input.sourceLanguage,
    targetLanguage: input.targetLanguage,
    ...(input.bookSummary === undefined ? {} : { bookSummary: input.bookSummary }),
    ...(input.description === undefined ? {} : { description: input.description }),
    ...(input.style === undefined ? {} : { style: input.style }),
    maxCharsPerChunk: charsBudgetFor(input.contextWindowTokens ?? null),
    done,
  });

  const work = input.units.filter((unit) => isWork(unit.state));
  const notTranslated: Record<string, number> = {};
  for (const unit of input.units) {
    if (isWork(unit.state)) continue;
    notTranslated[unit.state] = (notTranslated[unit.state] ?? 0) + 1;
  }

  let translated = settled.length;
  let identical = settled.filter((stored) => stored.outcome === "identical").length;
  let fellBack = 0;
  let tokensIn = 0;
  let tokensOut = 0;

  await inParallel(chunks, input.concurrency ?? 2, async (chunk, stopping) => {
    const signal = input.signal === undefined
      ? stopping
      : AbortSignal.any([input.signal, stopping]);

    // Read per chunk, never once before the loop: the registry fills up while
    // the run proceeds, and a chunk that started later should see what the
    // ones before it settled. This is the whole mechanism.
    const registry = await input.store.observed(input.cacheKey);
    const chunkTerms = mergeTerms(observedForChunk(registry, chunk.units), terms);

    const outcome = await translateChunk({
      chunk, terms: chunkTerms, backend: input.backend, signal,
      ...(input.log === undefined ? {} : { log }),
    });
    tokensIn += outcome.tokensIn;
    tokensOut += outcome.tokensOut;

    for (const unit of chunk.units) {
      const text = outcome.translated.get(unit.id);
      if (text === undefined) continue;

      // A translation identical to its source is a success, and it is counted:
      // above a few per cent it is the symptom of a model handing the input
      // back, which nobody notices by reading a page.
      const same = text === unit.source;
      await input.store.putTranslation({
        unitId: unit.id, text, cacheKey: input.cacheKey,
        attempts: outcome.attempts, outcome: same ? "identical" : "translated",
      });
      translated++;
      if (same) identical++;
      input.progress.report({ phase: "translate", done: translated, total: work.length, unitId: unit.id });
    }

    // Judged here rather than in `translateChunk`, because the count of a term
    // across the book is what decides, and only this level holds the book.
    // A declaration that loses the race for its source is dropped: the unit it
    // came from will show up in reconciliation like any other.
    for (const declaration of outcome.names) {
      for (const unit of chunk.units) {
        const text = outcome.translated.get(unit.id);
        if (text === undefined) continue;

        const term = observe({
          declaration, unit, translation: text,
          targetLanguage: input.targetLanguage, units: input.units,
        });
        if (term === null) continue;

        const first = await input.store.putObserved(input.cacheKey, term);
        if (first) {
          await input.store.event({
            code: "term-observed",
            severity: "info",
            payload: { source: term.source, target: term.target, unitId: term.unitId },
          });
          break;
        }

        // Losing the race for a source is the common case, not the exception:
        // every chunk after the one that settled a name is told the rendering
        // in its preamble and declares it back, and a retry re-declares what
        // the attempt before it already recorded. Re-reading the registry —
        // one store call, paid only on a lost race — says which case this is.
        // The same rendering coming back is agreement and stays silent; a
        // different one is the single case where the book's own evidence
        // disagreed with itself, and `candidates.ts` already treats that as a
        // question for the user rather than a failure. The unit reconciles
        // like any other; the question stays.
        const settled = (await input.store.observed(input.cacheKey))
          .find((held) => held.source === term.source);
        if (settled !== undefined && settled.target !== term.target) {
          await input.store.event({
            code: "term-unsettled",
            severity: "warning",
            payload: { source: term.source, proposed: term.target, unitId: term.unitId },
          });
        }
        break;
      }
    }

    for (const fallen of outcome.fellBack) {
      fellBack++;
      await input.store.putTranslation({
        unitId: fallen.unitId,
        text: chunk.units.find((unit) => unit.id === fallen.unitId)!.source,
        cacheKey: input.cacheKey, attempts: outcome.attempts, outcome: "fell-back",
      });
      // Declared, always. A unit that fell back to its source reads as
      // untranslated prose in the middle of a translated book, and the only
      // thing that separates it from a defect nobody knows about is this line.
      await input.store.event({
        code: "unit-fell-back",
        severity: "degradation",
        payload: {
          unitId: fallen.unitId, reason: fallen.reason, attempts: outcome.attempts,
          ...(outcome.lastAnswer ?? {}),
        },
      });
    }

    // Once per chunk, not once per unit: the chronicle says how big the loss
    // was, and the run events above are what say which units it touched.
    if (outcome.fellBack.length > 0) {
      log.record({
        level: "warn",
        code: "chunk-failed",
        detail: { units: outcome.fellBack.length, attempts: outcome.attempts },
      });
    }
  });

  return {
    units: { total: input.units.length, translated, fellBack, identical },
    notTranslated: notTranslated as Record<UnitState, number>,
    tokensIn,
    tokensOut,
  };
}
