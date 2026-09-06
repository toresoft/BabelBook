import { nullSink, type LlmBackend, type LogSink, type ProgressSink } from "../ports.ts";
import type { TermEntry } from "../glossary/index.ts";
import { isWork, type TranslationUnit } from "../epub/index.ts";
import { languageName } from "../translate/instructions.ts";
import { foreignScript } from "../translate/script.ts";
import { countPhrases, examplesFor, type CountedPhrase } from "./frequency.ts";

export interface Candidate extends TermEntry {
  origin: "extracted";
  /** Counted in the book, so the interface can show what a decision is worth. */
  occurrences: number;
  /** The first sentence the term appears in, for the user to decide by. */
  context: string;
  approval: "pending" | "approved" | "rejected";
}

export interface OpenQuestion {
  source: string;
  question: string;
}

export interface CandidateReport {
  candidates: Candidate[];
  /**
   * Terms nobody settled: the model said it could not choose, or two answers
   * chose differently. They are declarations, not translation failures — no
   * unapproved terminology is applied, and they do not make a book incomplete.
   */
  open: OpenQuestion[];
  /** Proposed terms the book does not contain. */
  discarded: number;
  /** Nothing came back in the format. */
  abstained: boolean;
}

export interface ExtractInput {
  units: TranslationUnit[];
  backend: LlmBackend;
  sourceLanguage: string;
  targetLanguage: string;
  /** What the user wrote about the book. */
  description?: string;
  signal?: AbortSignal;
  /** Absent in the tests that only care about the report. */
  progress?: ProgressSink;
  /** The run's chronicle, when there is one to write to. */
  log?: LogSink;
  /** The budgets, as `plan.ts` takes its own: named so a test can make two batches of two terms. */
  siftMaxChars?: number;
  decideMaxChars?: number;
}

interface Proposal {
  source: string;
  rule: TermEntry["rule"];
  target?: string;
  note?: string;
}

const TERM_LINE = /^\[t:([^\]]+)\]\s*(.*)$/;
const OPEN_LINE = /^\[o:([^\]]+)\]\s*(.*)$/;
const KEEP_LINE = /^\[k:([^\]]+)\]/;
const RULES = new Set(["dnt", "prefer", "must"]);

/**
 * How much of each question is sent at a time.
 *
 * The same prudence as `plan.ts`, for the same reason and in the same unit: an
 * answer has to fit beside the question, and a list long enough to fill the
 * window comes back truncated — which for a list means silently shorter, since
 * a short list is a well-formed list.
 */
const SIFT_MAX_CHARS = 6000;
const DECIDE_MAX_CHARS = 6000;

/**
 * The phrases the book repeats, offered for judgement.
 *
 * The model is asked to strike out, not to remember: the counting has already
 * been done, exactly, and what is left is the one question a count cannot
 * answer.
 *
 * What it is asked is not the list of categories this phase used to ask for.
 * On a real book, given `elk`, `creek`, `trout`, `sled` and `deer` in batches
 * it answered, a model asked for "proper names, brands and technical terms"
 * kept `hangar`, `runway`, `throttle` and every capitalised word, and dropped
 * all five. It was not careless: none of the five is a name, a brand, or
 * technical, and `elk` looks like the most ordinary word on the page. It is
 * the one that came back as a moose.
 *
 * So the question is about the risk rather than the category, the risky kind
 * is named second and named concretely, and the sentence a model needs in
 * order to keep a common word is written down instead of implied.
 */
function buildSiftPrompt(phrases: CountedPhrase[], input: ExtractInput): string {
  return [
    `You are preparing a ${languageName(input.sourceLanguage)} book`
      + ` for translation into ${languageName(input.targetLanguage)}.`,
    "Below is what this book repeats, counted, with the number of occurrences.",
    "Most of it is ordinary language and is not your concern.",
    "",
    "Keep a phrase when rendering it two different ways would damage the book.",
    "Two kinds qualify, and the second is the kind that gets missed:",
    "",
    "- names this book invents or insists on: people, places, machines, brands;",
    "- ordinary words whose obvious rendering is the wrong one here — an animal,",
    "  a plant, a landform, a tool, a unit of measure, a part of a weapon or of",
    "  an aircraft, a word this book uses in a sense of its own.",
    "",
    "A word can be perfectly common and still qualify: what has to be unobvious",
    "is the rendering, not the word. Drop everything else.",
    "",
    "Answer in exactly this format and nothing else:",
    "",
    "KEEP <count>",
    "[k:<phrase, copied exactly as it appears below>]",
    "END",
    "",
    "Keep nothing rather than keep something you would have to guess at.",
    ...describing(input),
    "",
    "Phrases:",
    ...phrases.map((phrase) => `- ${phrase.source} (${phrase.occurrences})`),
  ].join("\n");
}

/**
 * The terms that survived, each with the book's own evidence for it.
 *
 * Three passages rather than one sentence, and from parts of the book that are
 * far apart. A rendering is a decision about every place a word occurs, and a
 * model shown one occurrence decides for one occurrence: `creek` in a fishing
 * chapter and `creek` seen from three hundred feet are the same word and not
 * the same sentence. The passages are what make the difference between a rule
 * and a guess with a rule's authority.
 */
function buildDecidePrompt(
  terms: Array<{ source: string; examples: string[] }>,
  input: ExtractInput,
): string {
  const to = languageName(input.targetLanguage);

  return [
    `You are preparing a ${languageName(input.sourceLanguage)} book`
      + ` for translation into ${to}.`,
    "For each term below you are given up to three passages, from different",
    "parts of the book, where it occurs. Decide how each term is to be handled.",
    "",
    "Answer in exactly this format and nothing else:",
    "",
    "TERMS <count>",
    "[t:<term>] rule=dnt note=<why>",
    `[t:<term>] rule=must target=<required rendering, in ${to}>`,
    `[t:<term>] rule=prefer target=<preferred rendering, in ${to}>`,
    "OPEN <count>",
    "[o:<term>] <the question you could not answer>",
    "END",
    "",
    "Use dnt for a term to leave untouched, must for one whose rendering is fixed,",
    "prefer for one where a rendering is recommended but not obligatory.",
    "Put a term in OPEN rather than guessing when you cannot decide.",
    "The OPEN section may be omitted when there is nothing to ask.",
    ...describing(input),
    "",
    ...terms.flatMap((term) => [
      "",
      `TERM ${term.source}`,
      ...term.examples.map((example) => `- ${example}`),
    ]),
  ].join("\n");
}

function describing(input: ExtractInput): string[] {
  return input.description === undefined || input.description === ""
    ? []
    : ["", "What the reader says about this book:", input.description];
}

/**
 * The phrases the model kept, or nothing.
 *
 * The shape is checked before anything is read out of it, as `parseAnswer`
 * does and for the same reason: an answer that is nearly the format is not the
 * format, and a list is the one answer whose damage is invisible — half a list
 * reads exactly like a whole one.
 */
function parseKept(raw: string): string[] | null {
  const lines = raw.split(/\r?\n/).map((line) => line.trim());
  const start = lines.findIndex((line) => /^KEEP\s+\d+$/.test(line));
  const end = lines.indexOf("END");
  if (start === -1 || end === -1 || end < start) return null;

  const declared = Number(/^KEEP\s+(\d+)$/.exec(lines[start]!)![1]);
  const kept: string[] = [];

  for (const line of lines.slice(start + 1, end)) {
    if (line === "") continue;
    const matched = KEEP_LINE.exec(line);
    if (matched === null) return null;
    kept.push(matched[1]!.trim());
  }

  return kept.length === declared ? kept : null;
}

/**
 * One answer's terms, or nothing.
 *
 * The shape is checked before anything is read out of it: header, terminator,
 * and a declared count that matches what arrived. An answer that is nearly the
 * format is not the format — reading it anyway is how a book acquires
 * terminology nobody wrote.
 */
function parseAnswer(raw: string): { terms: Proposal[]; open: OpenQuestion[] } | null {
  const lines = raw.split(/\r?\n/).map((line) => line.trim());
  const start = lines.findIndex((line) => /^TERMS\s+\d+$/.test(line));
  const end = lines.indexOf("END");
  if (start === -1 || end === -1 || end < start) return null;

  const declared = Number(/^TERMS\s+(\d+)$/.exec(lines[start]!)![1]);
  const body = lines.slice(start + 1, end);

  const terms: Proposal[] = [];
  const open: OpenQuestion[] = [];
  let section: "terms" | "open" = "terms";

  for (const line of body) {
    if (line === "") continue;
    if (/^OPEN\s+\d+$/.test(line)) {
      section = "open";
      continue;
    }

    if (section === "open") {
      const matched = OPEN_LINE.exec(line);
      if (matched === null) return null;
      open.push({ source: matched[1]!.trim(), question: matched[2]!.trim() });
      continue;
    }

    const matched = TERM_LINE.exec(line);
    if (matched === null) return null;

    const fields = new Map<string, string>();
    for (const pair of matched[2]!.matchAll(/(\w+)=([^=]*?)(?=\s+\w+=|$)/g)) {
      fields.set(pair[1]!, pair[2]!.trim());
    }

    const rule = fields.get("rule") ?? "";
    if (!RULES.has(rule)) return null;

    const target = fields.get("target");
    // A rendering rule with nothing to render as says nothing, and the
    // glossary would refuse it later: refuse it here, while it is still one
    // answer rather than a book's terminology.
    if (rule !== "dnt" && (target === undefined || target === "")) return null;

    terms.push({
      source: matched[1]!.trim(),
      rule: rule as TermEntry["rule"],
      ...(target === undefined || target === "" ? {} : { target }),
      ...(fields.get("note") === undefined ? {} : { note: fields.get("note")! }),
    });
  }

  return terms.length === declared ? { terms, open } : null;
}

function sameProposal(a: Proposal, b: Proposal): boolean {
  return a.rule === b.rule && (a.target ?? "") === (b.target ?? "");
}

/** As many items as fit the budget, and never none: a batch of one still asks. */
function batched<T>(items: T[], width: (item: T) => number, maxChars: number): T[][] {
  const batches: T[][] = [];
  let batch: T[] = [];
  let chars = 0;

  for (const item of items) {
    if (batch.length > 0 && chars + width(item) > maxChars) {
      batches.push(batch);
      batch = [];
      chars = 0;
    }
    batch.push(item);
    chars += width(item);
  }
  if (batch.length > 0) batches.push(batch);

  return batches;
}

export async function extractCandidates(input: ExtractInput): Promise<CandidateReport> {
  const log = input.log ?? nullSink;
  const work = input.units.filter((unit) => isWork(unit.state));

  const counted = countPhrases(input.units);
  const siftBatches = batched(
    counted,
    (phrase) => `- ${phrase.source} (${phrase.occurrences})\n`.length,
    input.siftMaxChars ?? SIFT_MAX_CHARS,
  );

  // A book with nothing to count is a book with no terminology, not a book
  // nobody read: there was no question to fail to answer.
  if (siftBatches.length === 0) return { candidates: [], open: [], discarded: 0, abstained: false };

  let asked = 0;
  let total = siftBatches.length;
  const step = (): void => {
    asked++;
    input.progress?.report({ phase: "candidates", done: asked, total });
  };

  const call = async (prompt: string, batch: number, of: number, stage: string): Promise<string> => {
    input.signal?.throwIfAborted();
    const began = Date.now();
    const result = await input.backend.call({
      prompt,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    log.record({
      level: "debug",
      code: "batch-finished",
      detail: {
        phase: "candidates",
        stage,
        batch,
        of,
        tokensIn: result.tokensIn,
        tokensOut: result.tokensOut,
        reasoningTokens: result.reasoningTokens,
        finishReason: result.finishReason,
        elapsedMs: Date.now() - began,
      },
    });
    return result.text;
  };

  // The counting is exact and the sifting is not, so a phrase kept under a
  // spelling the book does not use is dropped here rather than carried: the
  // list it came from is the list it has to be in.
  const known = new Map(counted.map((phrase) => [phrase.source.toLowerCase(), phrase.source]));
  const kept: string[] = [];
  let sifted = 0;

  for (const [at, batch] of siftBatches.entries()) {
    const answer = await call(buildSiftPrompt(batch, input), at, siftBatches.length, "sift");
    step();

    const parsed = parseKept(answer);
    if (parsed === null) continue;
    sifted++;

    for (const phrase of parsed) {
      const source = known.get(phrase.toLowerCase());
      if (source !== undefined && !kept.includes(source)) kept.push(source);
    }
  }

  // Nothing came back in the format at all. Not the same as a book with no
  // terms in it, which is a book that was read and found to have none.
  if (sifted === 0) return { candidates: [], open: [], discarded: 0, abstained: true };

  const withExamples = kept.map((source) => ({
    source,
    examples: examplesFor(source, input.units),
  }));
  const decideBatches = batched(
    withExamples,
    (term) => `TERM ${term.source}\n${term.examples.join("\n")}\n`.length,
    input.decideMaxChars ?? DECIDE_MAX_CHARS,
  );
  total += decideBatches.length;

  const proposals = new Map<string, Proposal[]>();
  const open = new Map<string, string>();
  let answered = 0;

  for (const [at, batch] of decideBatches.entries()) {
    const answer = await call(buildDecidePrompt(batch, input), at, decideBatches.length, "decide");
    step();

    const parsed = parseAnswer(answer);
    if (parsed === null) continue;
    answered++;

    for (const term of parsed.terms) {
      proposals.set(term.source, [...(proposals.get(term.source) ?? []), term]);
    }
    for (const question of parsed.open) open.set(question.source, question.question);
  }

  if (decideBatches.length > 0 && answered === 0) {
    return { candidates: [], open: [], discarded: 0, abstained: true };
  }

  const candidates: Candidate[] = [];
  let discarded = 0;

  for (const [source, proposed] of proposals) {
    // Two answers that disagree about the same term have not settled it.
    // Picking one of them would apply a rule the book's own evidence
    // contradicts, so the question goes to the user instead.
    if (!proposed.every((proposal) => sameProposal(proposal, proposed[0]!))) {
      open.set(source, `the answers proposed different rules for "${source}"`);
      continue;
    }

    const occurrences = work.reduce(
      (count, unit) => count + unit.source.split(source).length - 1,
      0,
    );
    // A term the book does not contain cannot be checked and cannot be
    // applied. It is counted rather than shown: a proposal about another book
    // is noise in a list the user has to read one line at a time.
    if (occurrences === 0) {
      discarded++;
      continue;
    }

    const term = proposed[0]!;

    // A rendering nobody can apply is not a fact, it is a question. An
    // approved `must` in the wrong script is worse than a missing term: it
    // travels into every chunk that contains the source string, as an
    // instruction, and on a real book that is where the ideograms came from.
    const foreign = term.target === undefined
      ? null
      : foreignScript(source, term.target, input.targetLanguage, { minLetters: 1 });
    if (foreign !== null) {
      open.set(source, `the proposed rendering of "${source}" is written in ${foreign},`
        + ` which ${languageName(input.targetLanguage)} is not`);
      continue;
    }

    candidates.push({
      source,
      ...(term.target === undefined ? {} : { target: term.target }),
      rule: term.rule,
      ...(term.note === undefined ? {} : { note: term.note }),
      origin: "extracted",
      occurrences,
      context: work.find((unit) => unit.source.includes(source))!.source,
      approval: "pending",
    });
  }

  return {
    candidates,
    open: [...open].map(([source, question]) => ({ source, question })),
    discarded,
    abstained: false,
  };
}
