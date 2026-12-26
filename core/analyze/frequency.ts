import { isWork, type TranslationUnit } from "../epub/index.ts";
import { mentions } from "../translate/mentions.ts";

/**
 * What the book repeats, counted here rather than guessed by a model.
 *
 * The extraction used to read three passages of two thousand characters and
 * name the terms it found in them. On the book this was measured against that
 * is 1.23% of the text, and the arithmetic of what it missed is not subtle:
 * `elk` occurs twenty-two times and appeared in none of the three windows, so
 * it was never proposed, never approved, and came back as *alce* — a moose —
 * eighteen times. The same for `sled`, `yards`, `pounds`. A model cannot judge
 * a term it was never shown.
 *
 * Counting is the half of that work a computer does exactly and for nothing:
 * every unit is already in memory, and the answer is arithmetic rather than
 * inference. What a computer cannot do is say which of the counted phrases is
 * a term — that judgement needs to know what the words mean, and it is the
 * half that stays with the model.
 *
 * There was a temptation to do more here: to rank the counts so the list could
 * be short. Measured on a real book, nothing works. Raw frequency puts `said`
 * and `back` above every domain word in the novel. Weighting by how unevenly a
 * word is spread surfaces the copyright page. And using the book's own most
 * frequent words as a stop list — the one trick that needs no dictionary and
 * works in any language — throws away `creek` first, because a book about a
 * man fishing a creek says `creek` more than almost anything else. Every
 * ranking that works needs a reference corpus this project does not have and
 * should not carry in ten languages. So the counting counts, the budget bounds
 * what is sent, and the sorting says only what it can defend: a phrase the
 * book repeats more often has more places to disagree with itself.
 */
export interface CountedPhrase {
  /**
   * The phrase as the book writes it.
   *
   * Counted case-insensitively and reported in the spelling the book uses
   * most, because the capital is part of the term: an entry for `Go` is about
   * the language, and does not apply to the verb.
   */
  source: string;
  /** Times it occurs across the work units. */
  occurrences: number;
  /** How many work units contain it: a term that lives in one scene is not the book's. */
  units: number;
}

export interface CountOptions {
  /** The longest phrase to count, in words. */
  maxWords?: number;
  minOccurrences?: number;
  limit?: number;
  /** How many of the book's commonest words count as its closed class. */
  commonWords?: number;
}

/** Long enough for `rabbit brush` and `needle in the green`, short enough not to count sentences. */
const MAX_WORDS = 4;

/**
 * The same floor `observed.ts` argues for, for the same reason: a term the
 * book contains once cannot be rendered inconsistently, because there is no
 * second place to disagree with.
 */
const MIN_OCCURRENCES = 2;

/**
 * How many phrases may be sent for judgement.
 *
 * A budget, not an opinion — the sorting above it cannot tell a term from a
 * turn of phrase, so this number decides only how deep into the book's
 * vocabulary the model is allowed to look. On the novel this was measured
 * against, fifteen hundred reaches everything the book repeats a dozen times
 * or more, which includes every term whose inconsistency was visible in the
 * finished translation, and costs about eight thousand tokens to ask about.
 *
 * Below it the tail is not unprotected: `observed.ts` keeps a rendering the
 * moment a model declares one, from two occurrences up. That net is for terms
 * nobody decided; this list is for the ones somebody should.
 */
const MAX_PHRASES = 1500;

/** Three, and the reason is in `examplesFor`. */
const EXAMPLES = 3;

/**
 * How many of the book's own commonest words are treated as its furniture.
 *
 * Every language glues its phrases together with a few dozen words, and which
 * ones they are is answered by the book itself: no dictionary, no tagger, no
 * list to keep in ten languages. What the answer is used for is the whole
 * point. Filtering *words* by this measure is the mistake this file already
 * warns about — a novel about a man fishing a creek says `creek` more than
 * almost anything, so the book's own frequency list throws its most important
 * term away first. Filtering *phrases* by it is the opposite: `the Beast` and
 * `and Jasper` are not terms, they are a term with the language stuck to it,
 * and a rule minted on one fires wherever that grammar occurs.
 *
 * So it never touches a single word, and it strikes out any longer phrase
 * built out of the furniture. `Grand Junction`, `rabbit brush` and `wind sock`
 * are untouched: they are made of words this book does not lean on.
 *
 * And it only applies where it means something. A closed class is a small part
 * of a vocabulary, not most of one: below a vocabulary three times its size —
 * a page, a test fixture, a book of captions — there is no furniture to tell
 * apart from the room, and nothing is struck out.
 */
const COMMON_WORDS = 30;

const WORD = /[\p{L}\p{N}][\p{L}\p{N}'’\-]*/gu;

/** The phrases the book repeats, most repeated first. */
export function countPhrases(
  units: TranslationUnit[],
  options: CountOptions = {},
): CountedPhrase[] {
  const maxWords = options.maxWords ?? MAX_WORDS;
  const minOccurrences = options.minOccurrences ?? MIN_OCCURRENCES;
  const limit = options.limit ?? MAX_PHRASES;
  const commonWords = options.commonWords ?? COMMON_WORDS;

  const occurrences = new Map<string, number>();
  const spread = new Map<string, { last: string; units: number }>();
  const surfaces = new Map<string, Map<string, number>>();

  for (const unit of units) {
    if (!isWork(unit.state)) continue;

    const text = unit.source;
    const tokens = [...text.matchAll(WORD)];

    for (let start = 0; start < tokens.length; start++) {
      let phrase = "";

      for (let length = 0; length < maxWords && start + length < tokens.length; length++) {
        const token = tokens[start + length]!;

        if (length > 0) {
          const previous = tokens[start + length - 1]!;
          const between = text.slice(previous.index + previous[0].length, token.index);
          // Only a single space joins two words into a phrase that can be
          // looked for again. Anything else between them — a comma, a line
          // break, a placeholder — and the joined form is not a string this
          // book contains, so no rule written on it could ever match.
          if (between !== " ") break;
          phrase += " ";
        }
        phrase += token[0];

        const key = phrase.toLowerCase();
        occurrences.set(key, (occurrences.get(key) ?? 0) + 1);

        const seen = spread.get(key);
        if (seen === undefined) spread.set(key, { last: unit.id, units: 1 });
        else if (seen.last !== unit.id) {
          seen.last = unit.id;
          seen.units++;
        }

        const forms = surfaces.get(key) ?? new Map<string, number>();
        forms.set(phrase, (forms.get(phrase) ?? 0) + 1);
        surfaces.set(key, forms);
      }
    }
  }

  const furniture = commonest_words(occurrences, commonWords);

  const counted: CountedPhrase[] = [];
  for (const [key, count] of occurrences) {
    if (count < minOccurrences) continue;
    // A phrase is struck out by the furniture it is built from; a word never
    // is. See `COMMON_WORDS` for why the difference is the whole of it.
    if (key.includes(" ") && key.split(" ").some((word) => furniture.has(word))) continue;
    counted.push({
      source: commonest(surfaces.get(key)!),
      occurrences: count,
      units: spread.get(key)!.units,
    });
  }

  // Ties are broken towards the shorter phrase and then alphabetically: not
  // because a shorter phrase is a better term, but because a list that comes
  // out in a different order on two runs of the same book is a list nobody can
  // review twice.
  counted.sort((a, b) =>
    b.occurrences - a.occurrences
    || words(a.source) - words(b.source)
    || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0)
  );

  return counted.slice(0, limit);
}

/**
 * Up to three passages where a term occurs, taken from parts of the book that
 * are far apart.
 *
 * The distance is the point, and it is the property `sample.ts` already argues
 * for: three passages from one scene are one passage read three times, and a
 * model asked to fix a rendering from them fixes it for that scene. A word
 * earns a rule by how the whole book uses it — `creek` in a fishing chapter
 * and `creek` seen from the air are the same decision only if both were on the
 * table.
 *
 * Fewer than three when the book has fewer: a term with two occurrences is
 * shown twice rather than padded.
 */
export function examplesFor(
  phrase: string,
  units: TranslationUnit[],
  count = EXAMPLES,
): string[] {
  const found = units.filter((unit) => isWork(unit.state) && mentions(unit.source, phrase));
  if (found.length <= count) return found.map((unit) => unit.source);

  const band = found.length / count;
  return Array.from({ length: count }, (_, at) => {
    // From the middle of each band, as `sampleBlocks` does: the edges of a
    // book are front matter and colophon more often than they are the book.
    const centre = Math.floor(at * band + band / 2);
    return found[Math.min(centre, found.length - 1)]!.source;
  });
}

/** The book's commonest single words, which is this language's closed class as this book uses it. */
function commonest_words(occurrences: Map<string, number>, howMany: number): Set<string> {
  const single = [...occurrences].filter(([key]) => !key.includes(" "));
  if (single.length <= howMany * 3) return new Set();

  single.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  return new Set(single.slice(0, howMany).map(([key]) => key));
}

function words(phrase: string): number {
  return phrase.split(" ").length;
}

function commonest(forms: Map<string, number>): string {
  let best = "";
  let seen = -1;
  for (const [form, count] of forms) {
    // `>` and not `>=`: on a tie the first spelling read wins, so the answer
    // does not depend on the order a Map happens to iterate in.
    if (count > seen) {
      best = form;
      seen = count;
    }
  }
  return best;
}
