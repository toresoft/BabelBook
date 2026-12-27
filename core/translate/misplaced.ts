import { RUNS_ON } from "./mentions.ts";
import { scriptsWritingIn } from "./script.ts";

/**
 * Translations that look as if they belonged to another paragraph.
 *
 * The one failure every other check lets through. An answer can carry the
 * right ids, whole markup and good Italian, and still say in each paragraph
 * what the next one says: in one real book a single answer swallowed two
 * paragraphs into one and moved the following twenty-five by a place, and the
 * book was called complete.
 *
 * Two things give it away, both measured on forty-five thousand paragraphs of
 * sixteen translated books, where they pointed at nothing that was right. The
 * paragraph where the shift begins or ends has an impossible length; and where
 * the answer catches up with itself, the same sentence is said twice in a row
 * for two originals that have nothing in common.
 *
 * A suspicion and not a verdict: it is worth asking again for, and worth
 * showing to somebody, and never a reason to throw a translation away.
 */

export interface Rendered {
  id: string;
  doc: string;
  source: string;
  text: string;
}

export type Misplacement =
  | "length"    // too long or too short to be this paragraph
  | "twin"      // says what its neighbour says
  | "between";  // nothing wrong with it but the company

/** Below this many characters a ratio says nothing. */
const SHORT = 25;
const LONG = 60;
/** Twice as wide as the widest one in a thousand good translations. */
const BOUNDS = { short: [0.35, 3], long: [0.55, 2] } as const;

const TWIN_WORDS = 5;
const TWIN_TEXT = 0.6;
const TWIN_SOURCE = 0.25;

/** The longest stretch of believable paragraphs seen inside one shift was seven. */
const REACH = 8;

/** The scripts that write one letter a sound: only between these do lengths compare. */
const SPELLS = new Set(["Latin", "Cyrillic", "Greek"]);

const WORD = new RegExp(`${RUNS_ON.source}|[\\p{L}\\p{M}\\p{N}]+`, "gu");

const bare = (text: string): string => text.replace(/<\/?\d+\/?>/g, "").replace(/\s+/g, " ").trim();
const wordsOf = (text: string): Set<string> => new Set(bare(text).toLowerCase().match(WORD) ?? []);

function alike(one: Set<string>, other: Set<string>): number {
  let shared = 0;
  for (const word of one) if (other.has(word)) shared++;
  return shared / Math.max(1, one.size + other.size - shared);
}

function spelt(language: string | null): boolean {
  const scripts = language === null ? null : scriptsWritingIn(language);
  return scripts !== null && [...scripts].every((script) => SPELLS.has(script));
}

function wrongLength({ source, text }: Rendered): boolean {
  const asked = bare(source).length;
  if (asked < SHORT) return false;
  const ratio = bare(text).length / asked;
  const [least, most] = asked < LONG ? BOUNDS.short : BOUNDS.long;
  return ratio < least || ratio > most;
}

/**
 * The doubtful ones of a stretch of the book, in the order it is read.
 *
 * Paragraphs that came back word for word are not looked at, and still count
 * as neighbours: a line of code between two paragraphs keeps them apart.
 */
export function misplaced(
  run: Rendered[], sourceLanguage: string | null, targetLanguage: string,
): Map<string, Misplacement> {
  const comparable = spelt(sourceLanguage) && spelt(targetLanguage);
  const why = new Array<Misplacement | undefined>(run.length);

  let previous: Set<string> | null = null;
  for (const [at, one] of run.entries()) {
    const words = one.text === one.source ? null : wordsOf(one.text);
    if (words !== null && comparable && wrongLength(one)) why[at] = "length";

    const before = run[at - 1];
    if (words !== null && previous !== null && before!.doc === one.doc
      && Math.min(words.size, previous.size) >= TWIN_WORDS
      && alike(words, previous) >= TWIN_TEXT
      && alike(wordsOf(one.source), wordsOf(before!.source)) <= TWIN_SOURCE) {
      why[at - 1] ??= "twin";
      why[at] ??= "twin";
    }
    previous = words;
  }

  let last = -1;
  for (let at = 0; at < run.length; at++) {
    if (why[at] === undefined) continue;
    if (last !== -1 && at - last <= REACH && run[last]!.doc === run[at]!.doc) {
      for (let inner = last + 1; inner < at; inner++) {
        if (run[inner]!.text !== run[inner]!.source) why[inner] = "between";
      }
    }
    last = at;
  }

  return new Map(run.flatMap((one, at) => why[at] === undefined ? [] : [[one.id, why[at]!] as const]));
}
