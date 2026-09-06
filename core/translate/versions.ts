import { createHash } from "node:crypto";

/**
 * The contract a translation was produced under, versioned by hand.
 *
 * Changing the instructions, the window strategy or the identity of a glossary
 * changes what a translation means. If the key did not move with them, a
 * resumed run would reuse work made under a different contract — silently, and
 * nobody would find it by reading the book.
 *
 * Whoever edits `instructions.ts` or `schema.ts` raises `PROMPT_VERSION` in the
 * same commit; whoever edits `plan.ts`'s context window raises
 * `CONTEXT_VERSION`.
 *
 * 2: the instructions state the format contract — the header, the marker, the
 * terminator, the count, and a worked example — instead of asking for "the
 * format you are given" and naming none of it. Under version 1 a model that
 * translated perfectly answered in prose, and every unit fell back to source;
 * nothing produced under it is worth reusing, which is what this bump says.
 *
 * 3: version 2 overcorrected. It was 1631 characters, 78% of them protocol and
 * 47 of them the work, and a model spends its attention where the words are:
 * on a real book, one obeyed every rule of the format and answered 645 units
 * of 1686 in another language. Version 3 states the rules once, lets the example
 * carry what prose belaboured, and says the work twice — first and last — with
 * the target language repeated in the payload, immediately above the units.
 * Work made under version 2 was produced under instructions that let this
 * happen, and is not worth reusing.
 *
 * 4: the structured answer gained an optional channel, `names`, with which the
 * model declares the renderings it chose for recurring names, and the preamble
 * can carry observed entries marked as such. Work made under version 3 never
 * saw them: reusing it under 4 would mount a book half bound by the registry
 * and half not, and reconciliation could not tell the two halves apart.
 */
export const PROMPT_VERSION = 4;
export const CONTEXT_VERSION = 1;

/**
 * 2: the pass asks the translator's question — would you translate this line
 * or retype it — instead of a classifier's, judges the whole line, carries the
 * element and class beside the text, and flattens each block onto one line.
 * Under version 1, measured on a real book by the prototype this came from,
 * the model called 432 blocks code, at least 86 of them plain prose.
 *
 * It does NOT go into `cacheKey`. The code index is keyed separately, because
 * a translation was not produced by this question and must not be thrown away
 * when this question is corrected.
 */
export const CODE_INDEX_VERSION = 2;

/**
 * 2: the pass counts what the book repeats and asks the model to judge the
 * count, instead of naming the terms it can see in three sampled passages.
 * Measured on a real book, those passages were 1.23% of the text: `elk`, with
 * twenty-two occurrences, fell outside all three, was never proposed and never
 * approved, and the translation called it a moose for the length of the novel.
 * A report made under version 1 is a report about a page and a half, and the
 * terms it does not mention are not terms the book does not have.
 *
 * 3: version 2 counted the whole book and then asked the wrong question about
 * the count. Given `elk`, `creek`, `trout`, `sled` and `deer` in batches it
 * answered, a model asked to keep "proper names, brands and technical terms"
 * kept the hangar and the throttle and dropped all five — and minted rules for
 * `the Beast` and `and Jasper`, because the counting handed it phrases with
 * the language still stuck to them. The count now drops what the book's own
 * commonest words glue together, and the question asks about the risk instead
 * of the category. A report made under version 2 is a report that looked at
 * everything and was asked about the half that was never in danger.
 *
 * 4: version 3 asked for the phrases to keep, and a list is the one answer
 * whose damage is invisible — half a list reads like a whole one, and an empty
 * one reads like a considered "none of these". On a real book three sifting
 * batches of four contributed nothing and nothing recorded it: `elk` was the
 * twenty-second phrase of the second batch. The question now takes a verdict
 * on every phrase, the batches are short enough to finish answering, and a
 * batch that comes back unreadable or short says so.
 *
 * 5: version 4 asked for a verdict per phrase and read only one spelling of
 * it. Twelve sifting batches of thirteen came back with the envelope right and
 * not one line matching a phrase; the thirteenth matched all hundred and
 * twenty. The reading now takes off the bullet, the number and the bracket a
 * model puts in front of a line, and falls back to position when the answer
 * rules on everything and names nothing — and says on the record what it
 * actually received when a batch still comes back unrecognised.
 *
 * Like `CODE_INDEX_VERSION`, it does NOT go into `cacheKey`: a translation was
 * not produced by this question, and correcting this question must not throw
 * the translation away.
 */
export const CANDIDATES_VERSION = 5;

export interface CacheKeyInput {
  /**
   * The book the translation was made from.
   *
   * Everything else here describes how the work was done; this says what it
   * was done to. A source replaced under a project that keeps its id is a
   * different book, and its unit ids collide with the old one's.
   */
  sourceSha256: string;
  /** The model spec as it was written, verbatim: it is part of the identity. */
  modelId: string;
  /**
   * How hard the model was asked to think, resolved — an unchosen preference
   * already turned into what the run will actually do.
   *
   * Resolved rather than as chosen, so two configurations that call the model
   * the same way produce the same key even when one says it and the other
   * leaves it implied. Opaque here on purpose: which strengths exist is the
   * provider layer's vocabulary, and the core only has to hash what it was
   * told the work was done under.
   */
  reasoning: string;
  /**
   * Which contract the answer travelled under.
   *
   * The two are different instructions, so they are different work: a chunk
   * translated under a schema was told almost nothing about a format, and one
   * translated in words was told a great deal. Reusing one for the other would
   * be reusing work made under rules the run never applied.
   */
  format: "text" | "schema";
  sourceLanguage: string;
  targetLanguage: string;
  /** `name@version` for every active glossary, in any order. */
  glossaries: string[];
  /**
   * Whether the run recorded and reimposed the renderings it chose.
   *
   * It is an input, not a product: the registry itself is derived from the run
   * and cannot be in the key — it would change while the run proceeds and
   * invalidate the work just done. Whether it was switched on is a fact about
   * how the work was commissioned, and work commissioned both ways is
   * different work.
   */
  registry: boolean;
}

export interface Versions {
  prompt: number;
  context: number;
}

/**
 * The key under which a translation may be reused.
 *
 * The glossaries are sorted, so the same set always reads the same however it
 * was loaded, and the whole input is JSON-encoded rather than joined with a
 * separator: a glossary named `a@1","b@1` must not be able to produce the key
 * of the two-glossary set, and any separator we could pick is a character a
 * name is allowed to contain.
 */
export function cacheKey(
  input: CacheKeyInput,
  versions: Versions = { prompt: PROMPT_VERSION, context: CONTEXT_VERSION },
): string {
  const canonical = JSON.stringify({
    prompt: versions.prompt,
    context: versions.context,
    source: input.sourceSha256,
    model: input.modelId,
    reasoning: input.reasoning,
    format: input.format,
    from: input.sourceLanguage,
    to: input.targetLanguage,
    glossaries: [...input.glossaries].sort(),
    registry: input.registry,
  });

  return createHash("sha256").update(canonical, "utf8").digest("hex");
}
