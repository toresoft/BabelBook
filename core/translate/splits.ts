import { nullSink, type LlmBackend, type LogSink } from "../ports.ts";
import { languageName } from "./instructions.ts";

/**
 * The common nouns a finished translation renders in more than one way.
 *
 * Names are kept together by the renderings the model declares. It does not
 * declare the ordinary words, because nothing about them looks like a choice
 * while one chunk is being written: the choice only shows across chunks. So it
 * is looked for afterwards, in the text already held, by counting which words
 * of the translation go with which words of the source.
 *
 * Counting finds the candidates and nothing more. That a `bank` is a *riva* in
 * one place and a *banca* in another is right, and no count can tell it from
 * a slip: that is one question to the model, for the whole book.
 */
export interface WrittenUnit {
  id: string;
  source: string;
  text: string;
}

export interface Rendering {
  /** As the translation writes it most often. */
  target: string;
  /** The units that use it for this noun. */
  units: string[];
}

export interface Split {
  /** The noun, as the book writes it most often. */
  source: string;
  /** Two or more, the commonest first. */
  renderings: Rendering[];
}

export interface SplitInput {
  units: WrittenUnit[];
  sourceLanguage: string;
  targetLanguage: string;
  /** Terms that already have a rendering: somebody decided those. */
  known: string[];
}

interface Grammar {
  /** What stands before a noun. It is how one is told from a verb without a dictionary. */
  before: Set<string>;
  /** The word without what number does to it. */
  stem(word: string): string;
}

const set = (words: string): Set<string> => new Set(words.split(" "));
const cut = (word: string, ending: RegExp): string => {
  const stem = word.replace(ending, "");
  return stem.length >= 3 ? stem : word;
};

/** A language that is not here is not looked at: without its articles every word is a noun. */
const GRAMMARS: Record<string, Grammar> = {
  en: {
    before: set("the a an my his her its our your their this that these those no some any every each"
      + " another one two three four"),
    stem: (word) => word.length <= 3 ? word
      : word.replace(/ies$/, "y").replace(/(?<=s|x|z|ch|sh)es$/, "").replace(/(?<!s)s$/, ""),
  },
  it: {
    before: set("il lo la l i gli le un uno una del dello della dell dei degli delle al allo alla all ai agli"
      + " alle dal dallo dalla dall dai dagli dalle nel nello nella nell nei negli nelle sul sullo sulla sull sui"
      + " sugli sulle col mio mia miei mie tuo tua suo sua suoi sue nostro nostra loro questo questa questi queste"
      + " quel quello quella quell quei quegli quelle ogni qualche nessun nessuno nessuna due tre quattro di da in"
      + " con per a senza d"),
    stem: (word) => cut(word, /h?[aeiouàèéìòù]{1,2}$/u),
  },
  fr: {
    before: set("le la l les un une des du de d au aux mon ma mes ton ta tes son sa ses notre nos votre vos leur"
      + " leurs ce cet cette ces chaque quelque quelques aucun aucune deux trois quatre en avec sans par pour"),
    stem: (word) => cut(word, /(?:aux|e?[sx]|e)$/u),
  },
  es: {
    before: set("el la los las un una unos unas del al mi mis tu tus su sus nuestro nuestra este esta estos estas"
      + " ese esa esos esas aquel aquella cada algún alguna ningún ninguna dos tres cuatro de en con sin por para"),
    stem: (word) => cut(word, /(?:[aeo]s?|s)$/u),
  },
  pt: {
    before: set("o a os as um uma uns umas do da dos das no na nos nas ao à aos às pelo pela meu minha seu sua"
      + " seus suas nosso nossa este esta estes estas esse essa esses essas aquele aquela cada algum alguma nenhum"
      + " nenhuma dois duas três quatro de em com sem por para"),
    stem: (word) => cut(word, /(?:[aeo]s?|s)$/u),
  },
  de: {
    before: set("der die das den dem des ein eine einen einem einer eines kein keine keinen keinem keiner mein"
      + " meine meinen meinem meiner sein seine seinen seinem seiner ihr ihre ihren ihrem ihrer unser unsere dieser"
      + " diese dieses diesen diesem jeder jede jedes jeden jedem zwei drei vier im am zum zur vom beim ins ans"),
    stem: (word) => cut(word.replace(/ä/g, "a").replace(/ö/g, "o").replace(/ü/g, "u"), /(?:e[nrsm]?|n|s)$/u),
  },
  nl: {
    before: set("de het een mijn zijn haar hun ons onze jouw uw deze dit die dat elke elk iedere ieder geen twee"
      + " drie vier van in op met zonder voor"),
    stem: (word) => cut(word, /(?:en|s|e)$/u),
  },
};

const base = (language: string): string => language.toLowerCase().split(/[-_]/)[0]!;

/** Fewer than this and the book has no habit to speak of. */
const MIN_UNITS = 5;
/** A rendering used once is a slip or a coincidence, and not worth asking about. */
const MIN_USES = 2;
/** The same for a word used hundreds of times. */
const MIN_SHARE = 0.08;
/** How often a word follows an article, in the languages above, when it is a noun. */
const NOUN_SOURCE = 0.35;
const NOUN_TARGET = 0.3;
/** How much likelier a rendering must be beside its noun than anywhere else. */
const MIN_LIFT = 3;
/** And how much of its own life it must spend there: `parte` is beside everything. */
const MIN_FIDELITY = 0.25;
const MAX_RENDERINGS = 4;

/** One side of the book, word by word. */
interface Side {
  /** The words of each unit. */
  words: Array<Set<string>>;
  /** How many units each is in. */
  units: Map<string, number>;
  /** How much of the time each follows an article. */
  noun(word: string): number;
  /** Whether it is written with a capital more often than not, away from the start. */
  name(word: string): boolean;
  /** As the book writes it most. */
  face(word: string): string;
}

const more = <K>(map: Map<K, number>, key: K): void => { map.set(key, (map.get(key) ?? 0) + 1); };

function sideOf(texts: string[], grammar: Grammar): Side {
  const units = new Map<string, number>();
  const seen = new Map<string, number>();
  const led = new Map<string, number>();
  const inside = new Map<string, number>();
  const capital = new Map<string, number>();
  const faces = new Map<string, Map<string, number>>();

  const words = texts.map((text) => {
    const found = new Set<string>();
    let previous = "";
    for (const written of text.replace(/<\/?\d+\/?>/g, " ").match(/[\p{L}\p{M}]+/gu) ?? []) {
      const low = written.toLowerCase();
      if (low.length >= 3 && !grammar.before.has(low)) {
        const word = grammar.stem(low);
        found.add(word);
        more(seen, word);
        if (grammar.before.has(previous)) more(led, word);
        if (previous !== "") {
          more(inside, word);
          if (/^\p{Lu}/u.test(written)) more(capital, word);
        }
        let of = faces.get(word);
        if (of === undefined) faces.set(word, of = new Map());
        more(of, low);
      }
      previous = low;
    }
    for (const word of found) more(units, word);
    return found;
  });

  return {
    words,
    units,
    noun: (word) => (led.get(word) ?? 0) / (seen.get(word) ?? 1),
    name: (word) => (capital.get(word) ?? 0) * 2 > (inside.get(word) ?? 0),
    face: (word) => [...faces.get(word) ?? []].reduce((a, b) => b[1] > a[1] ? b : a, [word, 0])[0],
  };
}

export function splitRenderings(input: SplitInput): Split[] {
  const from = GRAMMARS[base(input.sourceLanguage)];
  const to = GRAMMARS[base(input.targetLanguage)];
  if (from === undefined || to === undefined) return [];

  const source = sideOf(input.units.map((unit) => unit.source), from);
  const target = sideOf(input.units.map((unit) => unit.text), to);
  // An article of the source among the words of the translation is a sentence
  // left behind, and it goes with everything.
  for (const words of target.words) for (const word of from.before) words.delete(word);
  const known = new Set(input.known.map((term) => from.stem(term.trim().toLowerCase())));

  const together = new Map<string, Map<string, number>>();
  source.words.forEach((words, at) => {
    for (const word of words) {
      if (source.units.get(word)! < MIN_USES) continue;
      let beside = together.get(word);
      if (beside === undefined) together.set(word, beside = new Map());
      for (const other of target.words[at]!) more(beside, other);
    }
  });

  /** How much two words go together: one when neither is ever without the other. */
  const bond = (word: string, other: string): number =>
    2 * (together.get(word)?.get(other) ?? 0) / (source.units.get(word)! + target.units.get(other)!);
  const strongest = new Map<string, number>();
  for (const [word, beside] of together) {
    let most = 0;
    for (const other of beside.keys()) most = Math.max(most, bond(word, other));
    strongest.set(word, most);
  }

  /**
   * What each word of a sentence's translation is there for, as far as counting
   * can say: the source word it goes with best. Only a word it could well be
   * the rendering of, and one used enough to know, because a word seen twice
   * goes perfectly with everything around it.
   */
  const owners = new Map<number, Map<string, { word: string; bond: number }>>();
  const ownersIn = (at: number): Map<string, { word: string; bond: number }> => {
    let of = owners.get(at);
    if (of !== undefined) return of;
    owners.set(at, of = new Map());
    for (const word of source.words[at]!) {
      if (source.units.get(word)! <= MIN_USES) continue;
      const enough = 0.8 * strongest.get(word)!;
      for (const other of target.words[at]!) {
        const tie = bond(word, other);
        if (tie >= enough && tie > (of.get(other)?.bond ?? 0)) of.set(other, { word, bond: tie });
      }
    }
    return of;
  };
  const explained = (at: number, word: string, other: string): boolean => {
    const owner = ownersIn(at).get(other);
    return owner !== undefined && owner.word !== word && owner.bond > bond(word, other);
  };

  const found: Split[] = [];
  for (const [word, uses] of source.units) {
    if (uses < MIN_UNITS || known.has(word) || source.noun(word) < NOUN_SOURCE) continue;
    if (base(input.sourceLanguage) !== "de" && source.name(word)) continue;

    let left = source.words.flatMap((words, at) => words.has(word) ? [at] : []);
    const renderings: Rendering[] = [];
    while (renderings.length < MAX_RENDERINGS && left.length >= MIN_USES) {
      const candidates = new Map<string, number[]>();
      for (const at of left) {
        for (const other of target.words[at]!) {
          if (target.noun(other) < NOUN_TARGET || explained(at, word, other)) continue;
          const units = candidates.get(other);
          if (units === undefined) candidates.set(other, [at]); else units.push(at);
        }
      }

      let best: { word: string; units: number[]; score: number } | undefined;
      for (const [other, units] of candidates) {
        const everywhere = target.units.get(other)!;
        if (units.length < Math.max(MIN_USES, MIN_SHARE * uses)) continue;
        if (units.length / left.length < MIN_LIFT * everywhere / input.units.length) continue;
        if (together.get(word)!.get(other)! / everywhere < MIN_FIDELITY) continue;
        const score = units.length * Math.sqrt(bond(word, other));
        if (best === undefined || score > best.score) best = { word: other, units, score };
      }
      if (best === undefined) break;

      const { word: chosen, units } = best;
      renderings.push({ target: target.face(chosen), units: units.map((at) => input.units[at]!.id) });
      left = left.filter((at) => !target.words[at]!.has(chosen));
    }
    if (renderings.length > 1) found.push({ source: source.face(word), renderings });
  }

  const astray = (split: Split): number =>
    split.renderings.slice(1).reduce((total, rendering) => total + rendering.units.length, 0);
  return found.sort((a, b) => astray(b) - astray(a));
}

/** What one question holds. The list is sorted, so what is left out is what is least divided. */
const MAX_ASKED = 80;
/** Places shown for each rendering, and how much of each. */
const EXAMPLES = 2;
const EXAMPLE_CHARS = 110;
/** Enough of an answer nobody could read to see what it was instead. */
const EXCERPT_CHARS = 300;

export interface SettleSplitsInput {
  splits: Split[];
  /** Unit id to its source text, for the examples. */
  sources: Map<string, string>;
  sourceLanguage: string;
  targetLanguage: string;
  backend: LlmBackend;
  signal?: AbortSignal;
  /** The run's chronicle, when there is one to write to. */
  log?: LogSink;
}

/** The passage around the word, on one line and without the inline markers. */
function excerpt(text: string, word: string, grammar: Grammar): string {
  const plain = text.replace(/<\/?\d+\/?>/g, "").replace(/\s+/g, " ").trim();
  if (plain.length <= EXAMPLE_CHARS) return plain;
  const stem = grammar.stem(word);
  const middle = [...plain.matchAll(/[\p{L}\p{M}]+/gu)]
    .find((found) => grammar.stem(found[0].toLowerCase()) === stem)?.index ?? 0;
  const from = Math.max(0, Math.min(middle - EXAMPLE_CHARS / 2, plain.length - EXAMPLE_CHARS));
  const cutAt = from === 0 ? 0 : plain.indexOf(" ", from) + 1;
  return `${cutAt === 0 ? "" : "…"}${plain.slice(cutAt, cutAt + EXAMPLE_CHARS)}`
    + (cutAt + EXAMPLE_CHARS < plain.length ? "…" : "");
}

function buildPrompt(input: SettleSplitsInput, asked: Split[], grammar: Grammar): string {
  const target = languageName(input.targetLanguage);
  return [
    `A book was translated from ${languageName(input.sourceLanguage)} into ${target} in many separate parts,`
      + " and some of its words came out in more than one way.",
    "For each word below say whether it is one thing that must be called the same throughout the book,"
      + " or a word whose rendering rightly changes from place to place.",
    "",
    `- one=<rendering>: it means the same thing in all the places shown. Give the ${target} word to use everywhere,`
      + " in its dictionary form, and choose it among the renderings listed: the one used most, unless it is wrong.",
    "- differ: it means different things, or it belongs to different expressions, or no rendering would be right everywhere.",
    "",
    "When in doubt answer differ: whatever you unify is translated again.",
    "",
    "Answer in exactly this form and nothing else, with one line for each word:",
    "SPLITS <count>",
    "[word] one=<rendering>",
    "[word] differ",
    "END",
    ...asked.flatMap((split) => [
      "",
      `WORD ${split.source}`,
      ...split.renderings.map((rendering) => {
        const places = rendering.units.slice(0, EXAMPLES).flatMap((id) => {
          const source = input.sources.get(id);
          return source === undefined ? [] : [`"${excerpt(source, split.source, grammar)}"`];
        });
        return `- ${rendering.target} (${rendering.units.length}): ${places.join(" / ")}`;
      }),
    ]),
  ].join("\n");
}

const wordsOf = (text: string, grammar: Grammar): Set<string> =>
  new Set((text.toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? []).map((word) => grammar.stem(word)));

/** The one rendering an answer speaks of, whatever its number. */
function chosenIn(split: Split, answer: string, grammar: Grammar): Rendering | undefined {
  const words = wordsOf(answer, grammar);
  const named = split.renderings.filter((rendering) => words.has(grammar.stem(rendering.target)));
  return named.length === 1 ? named[0] : undefined;
}

/**
 * What to call each of them, for those that are one thing.
 *
 * A word the answer does not settle in a way that can be checked is left as it
 * is. In particular a rendering the book never used is not taken: it would
 * have to be imposed on every paragraph that has the word, which is a new
 * translation and not an agreement between the ones there are.
 *
 * What came of it is written down whatever it was. A book where nothing was
 * settled looks the same from outside whether the model found every word
 * right or answered in a form nobody could read, and only one of the two is
 * well.
 */
export async function settleSplits(input: SettleSplitsInput): Promise<Map<string, string>> {
  const settled = new Map<string, string>();
  const from = GRAMMARS[base(input.sourceLanguage)];
  const grammar = GRAMMARS[base(input.targetLanguage)];
  const asked = input.splits.slice(0, MAX_ASKED);
  if (asked.length === 0 || from === undefined || grammar === undefined) return settled;

  input.signal?.throwIfAborted();
  const { text, tokensOut, reasoningTokens, finishReason } = await input.backend.call({
    prompt: buildPrompt(input, asked, from),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });

  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const end = lines.lastIndexOf("END");
  const differ = new Set<string>();
  const refused = new Set<string>();
  for (const line of end === -1 ? lines.slice(0, -1) : lines.slice(0, end)) {
    const [, source, said] = /^\[(.+?)\]\s*(?:one\s*=\s*(.+)|differ\b.*)$/i.exec(line) ?? [];
    const split = asked.find((one) => one.source === source?.trim().toLowerCase());
    if (split === undefined) continue;
    if (said === undefined) {
      differ.add(split.source);
      continue;
    }
    const words = said.replace(/["“”«»*]/g, "").trim().split(/\s+/);
    while (words.length > 1 && grammar.before.has(words[0]!.toLowerCase())) words.shift();
    const target = words.join(" ").replace(/[.;,]+$/, "");
    if (chosenIn(split, target, grammar) === undefined) refused.add(split.source);
    else settled.set(split.source, target);
  }

  const unanswered = asked.filter(({ source }) =>
    !settled.has(source) && !differ.has(source) && !refused.has(source)).length;
  const readable = unanswered === 0 && refused.size === 0;
  (input.log ?? nullSink).record({
    level: readable ? "info" : "warn",
    code: "nouns-asked",
    detail: {
      asked: asked.length, one: settled.size, differ: differ.size, refused: refused.size, unanswered,
      tokensOut, reasoningTokens, finishReason,
      ...(readable ? {} : { excerpt: text.slice(0, EXCERPT_CHARS) }),
    },
  });
  return settled;
}

/**
 * The units a choice undoes: those that render the noun in another of the ways
 * found, and nowhere in the chosen one.
 *
 * Not every unit that has the noun and lacks the rendering. A sentence may
 * have left the word out or turned it into a pronoun, and nobody found
 * anything wrong with those.
 */
export function astray(
  split: Split, target: string, targetLanguage: string, texts: Map<string, string>,
): string[] {
  const grammar = GRAMMARS[base(targetLanguage)];
  const chosen = grammar === undefined ? undefined : chosenIn(split, target, grammar);
  if (grammar === undefined || chosen === undefined) return [];
  const stem = grammar.stem(chosen.target);
  return split.renderings
    .filter((rendering) => rendering !== chosen)
    .flatMap((rendering) => rendering.units)
    .filter((id) => !wordsOf(texts.get(id) ?? "", grammar).has(stem));
}
