/**
 * Whether a text uses a term, asked in one place.
 *
 * It used to be `text.includes(term)`, written out in eight files, and it was
 * wrong both ways. On one real book the terms `e`, `g` and `ts` were found
 * inside other words in two thousand units, each of which then carried a rule
 * about nothing; on another, a term approved as `chain` was not found in the
 * sentences that begin with *Chain*, and those were translated without it.
 *
 * Every question about terminology asks this — what a chunk is told, what a
 * changed term undoes, how many times the screen says it appears — because a
 * preview counting one way and an invalidation counting another would quote
 * the reader a price for different work.
 */

const LETTER = String.raw`[\p{L}\p{M}\p{N}_]`;

/**
 * Scripts that write words with nothing between them, or join a particle to
 * them. The letter beside a term says nothing there about where it ends.
 */
export const RUNS_ON =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/**
 * What a word may grow at its end and still be the same word.
 *
 * Measured on the approved terms of twenty books: refusing every ending would
 * have lost `prompts`, `API keys` and `sandboxes` in seven thousand units.
 * A long word may end differently by two letters, which is a plural or a case
 * in most of the languages books come in; a short one only by a plural,
 * because two letters on `car` are `cared` and on `ts` are anything at all.
 */
function endings(term: string): string {
  const word = /\p{L}+$/u.exec(term)?.[0] ?? "";
  if (word === "") return "";
  // An acronym is exact but for the plural written in small: `HTTPS` is not
  // several `HTTP`.
  if (word === word.toUpperCase()) return word.length < 2 ? "" : "s?";
  if (word.length < 3) return "";
  if (word.length < 5) return /(?:[sxz]|[cs]h)$/i.test(word) ? "(?:e?s)?" : "s?";
  return String.raw`\p{L}{0,2}`;
}

/** An apostrophe is the typesetter's: straight or curly, the word is the same. */
const escaped = (text: string): string =>
  text.split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
    .replace(/['’]/g, "['’]")).join(String.raw`\s+`);

function patternOf(term: string): RegExp | null {
  const written = term.trim();
  if (written === "") return null;

  const starts = RUNS_ON.test(written[0]!) || !new RegExp(LETTER, "u").test(written[0]!)
    ? "" : `(?<!${LETTER})`;
  const last = written.at(-1)!;
  const ends = RUNS_ON.test(last) || !new RegExp(LETTER, "u").test(last)
    ? "" : `${endings(written)}(?!${LETTER})`;

  // A term in small letters is a word, and a word may open a sentence. One
  // with a capital is a name, and the capital is what tells it from the word
  // it was made of: `Go` is not `go`. A heading in capitals is neither.
  if (written === written.toLowerCase()) {
    return new RegExp(`${starts}${escaped(written)}${ends}`, "giu");
  }
  const shout = written.toUpperCase();
  const forms = shout === written ? escaped(written) : `(?:${escaped(written)}|${escaped(shout)})`;
  return new RegExp(`${starts}${forms}${ends}`, "gu");
}

/** One entry per term ever asked about: a few hundred, against millions of questions. */
const patterns = new Map<string, RegExp | null>();

function patternFor(term: string): RegExp | null {
  let pattern = patterns.get(term);
  if (pattern === undefined) {
    pattern = patternOf(term);
    patterns.set(term, pattern);
  }
  return pattern;
}

/** Whether the text uses the term, in any form the term can take. */
export function mentions(text: string, term: string): boolean {
  const pattern = patternFor(term);
  return pattern !== null && text.search(pattern) !== -1;
}

/** Where the first one is, ending included, or null when there is none. */
export function findMention(text: string, term: string): { start: number; end: number } | null {
  const pattern = patternFor(term);
  // `matchAll` works on a copy: `exec` would leave its place in a pattern that
  // every other question shares.
  const found = pattern === null ? undefined : text.matchAll(pattern).next().value;
  return found === undefined ? null : { start: found.index, end: found.index + found[0].length };
}

/** How many times it does. */
export function countMentions(text: string, term: string): number {
  const pattern = patternFor(term);
  return pattern === null ? 0 : [...text.matchAll(pattern)].length;
}

/**
 * What number does to a common noun, in the languages books are put into: the
 * last vowel becomes another, or something is added after it. Not any ending:
 * `porta` is not `porto` in the plural.
 */
function inflected(word: string): string {
  const [whole] = escaped(word).split(/\s+/);
  if (word.length < 4 || !/^\p{L}+$/u.test(word)) return whole!;
  const stem = word.replace(/[aeiouàèéìòù]{1,2}$/u, "");
  return stem.length < 2 || stem === word
    ? `${whole}(?:e?[snrm]|e|es|x)?`
    : `(?:${whole}(?:s|x|n|r)?|${stem}h?[ie])`;
}

const inflections = new Map<string, RegExp>();

function inflectionOf(rendering: string): RegExp {
  let pattern = inflections.get(rendering);
  if (pattern === undefined) {
    const words = rendering.trim().split(/\s+/).map(inflected).join(String.raw`\s+`);
    pattern = new RegExp(`(?<!${LETTER})${words}(?!${LETTER})`, "iu");
    inflections.set(rendering, pattern);
  }
  return pattern;
}

/**
 * Whether a translation carries the rendering it was given.
 *
 * Coarser on purpose: a rendering is inflected by the sentence it lands in,
 * and what is asked of the answer is that the word be there. The capital and
 * the drawing of an apostrophe are forgiven, because neither the start of a
 * sentence nor a typeface is a deviation — and a unit called deviant is a unit
 * paid for twice. So is the plural of a rendering in small letters, which is a
 * common noun; a name is itself or it is not.
 */
export function renders(translation: string, rendering: string): boolean {
  const plain = (text: string): string => text.toLowerCase().replace(/’/g, "'");
  if (plain(translation).includes(plain(rendering))) return true;
  return rendering.trim() !== "" && rendering === rendering.toLowerCase()
    && inflectionOf(rendering).test(translation);
}
