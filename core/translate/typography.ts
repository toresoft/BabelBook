import { looksLikeCode } from "../analyze/code-line.ts";

/**
 * The marks a book is written with, made the same from the first page to the last.
 *
 * Every chunk is a separate answer, and whether it says `l'acqua` or `l’acqua`
 * is decided there and nowhere else. Measured on sixteen translations: hardly
 * a paragraph mixes the two and every book does, one of them seven hundred
 * times one way and nine hundred the other.
 *
 * No model is asked. Which mark a book uses is counted, and putting one in the
 * place of another is a rule — so what is stored stays as it was answered, and
 * this is applied on the way into the EPUB. A book finished long ago gets it
 * by being written again.
 */

export type QuoteFamily = "straight" | "curly" | "angled";

export interface Convention {
  /** Null where the book gives no reason to prefer either. */
  apostrophe: "'" | "’" | null;
  quotes: QuoteFamily | null;
  /**
   * The author writes what people say without any mark, and the translation put
   * some around it here and there.
   */
  speech?: "unmarked";
}

const MARKS: Record<QuoteFamily, readonly [string, string]> = {
  straight: ["\"", "\""], curly: ["“", "”"], angled: ["«", "»"],
};

/**
 * The languages that write a quotation as one of the three families above.
 *
 * German opens with „, French puts a space inside «, Swedish closes at both
 * ends. Rewriting theirs by these rules would trade an unevenness for a
 * mistake.
 */
const SHARED_QUOTES = new Set(["it", "en", "es", "pt", "nl"]);

const LETTER = String.raw`[\p{L}\p{M}\p{N}]`;
const TAG = String.raw`(?:</?\d+/?>)*`;
/**
 * An apostrophe with a letter on both sides, whatever markup stands between —
 * or with a tag that opens against it, which is a word the model was not shown.
 */
const INNER = new RegExp(`(?<=${LETTER}${TAG})(['’])(?=${TAG}${LETTER}|<\\d+/?>)`, "gu");
/** Italian cuts words short and marks the cut. */
const CUT = /(?<=(?<![\p{L}\p{M}])(?:po|mo|be|va|fa|da|di|sta|to|vo|ca))(['’])(?![\p{L}\p{N}'’])/giu;
const DECADE = /(?<![\p{L}\p{N}'’])(['’])(?=\d0\b|\d\d\b(?!['’]))/gu;
/** What prose does not hang on a word and code does. */
const CODE_IN_TOKEN = /[()[\]{}=<>\\_/;`"]/;
const CODE_IN_TEXT = /[={}\\;`]|\w[([]["“«]|<\/?[a-z]/i;

/** Whatever a writer marks speech with, a dash at the start of the line included. */
const AUTHOR_MARKS = /[«»‹›“”„‟"‘‚‛「」『』《》〈〉]|(?<![\p{L}\p{N}])['’]|['’](?![\p{L}\p{N}])|^\s*[-–—]/u;
/** What is said, between its marks, with the stop that follows them. */
const SAID = /(?:«\s*([^«»]+?)\s*»|“([^“”]+)”|„([^„“”]+)[“”]|"([^"]+)")([.,]?)/g;
/** Speech opens a paragraph or follows a stop; a word somebody put between marks does not. */
const OPENS_SPEECH = /(?:^|[.:;!?…—–])\s*$/;
const GOES_ON = /(?:^|[.,:;!?…—–])\s*$/;
/** A book where fewer than one paragraph in a hundred has a mark does not use them to speak. */
const HARDLY_ANY = 0.01;

const primary = (language: string): string => language.split("-")[0]!.toLowerCase();
const count = (text: string, mark: RegExp): number => text.match(mark)?.length ?? 0;
const untagged = (text: string): string => text.replace(/<\/?\d+\/?>/g, "");

/** The marks this book should carry, counted over the whole of it. */
export function conventionOf(
  pairs: Array<{ source: string; text: string }>, targetLanguage: string,
): Convention {
  const tally = { source: [0, 0], text: [0, 0] };
  const quotes = {
    source: { straight: 0, curly: 0, angled: 0 }, text: { straight: 0, curly: 0, angled: 0 },
  };
  for (const pair of pairs) {
    for (const side of ["source", "text"] as const) {
      const text = untagged(pair[side]);
      for (const [mark] of text.matchAll(INNER)) tally[side][mark === "'" ? 0 : 1]!++;
      quotes[side].straight += count(text, /"/g);
      quotes[side].curly += count(text, /[“”]/g);
      quotes[side].angled += count(text, /[«»]/g);
    }
  }

  const unmarked = pairs.filter((pair) => !AUTHOR_MARKS.test(untagged(pair.source)));
  const added = unmarked.filter((pair) => /[«“„"]/.test(untagged(pair.text)));
  const speaking = added.filter((pair) => speaks(pair.text));
  const bare = pairs.length - unmarked.length < pairs.length * HARDLY_ANY && speaking.length * 2 > added.length;

  const [plain, typeset] = tally.source[0]! + tally.source[1]! > 0 ? tally.source : tally.text;
  return {
    apostrophe: plain! + typeset! === 0 ? null : typeset! >= plain! ? "’" : "'",
    quotes: SHARED_QUOTES.has(primary(targetLanguage)) ? familyOf(quotes.source, quotes.text) : null,
    ...(bare ? { speech: "unmarked" as const } : {}),
  };
}

type Tally = Record<QuoteFamily, number>;

/**
 * The author's, because the page was designed with them — except where most of
 * the translation went to the angled ones, which no English source would ask
 * for and which are therefore somebody's choice.
 */
function familyOf(source: Tally, text: Tally): QuoteFamily | null {
  const used = text.straight + text.curly + text.angled;
  if (used === 0) return null;
  if (text.angled * 2 > used) return "angled";
  if (source.straight + source.curly > 0) return source.curly >= source.straight ? "curly" : "straight";
  return text.curly >= text.straight ? "curly" : "straight";
}

/**
 * One text, in the book's marks.
 *
 * It errs towards leaving things as they are. A quote it cannot pair, a text
 * that holds code, a quotation inside another: each stays the way it came,
 * because an uneven mark is a blemish and a broken string is a mistake.
 */
export function unify(
  text: string, convention: Convention, targetLanguage: string,
  /** What it translates: a mark the author put there is never taken away. */
  source?: string,
): string {
  if (looksLikeCode(text)) return text;
  const { apostrophe, quotes, speech } = convention;
  let out = text;
  if (speech === "unmarked" && source !== undefined && !AUTHOR_MARKS.test(untagged(source))) {
    out = withoutSpeechMarks(out);
  }
  if (apostrophe !== null) out = withApostrophe(out, apostrophe, primary(targetLanguage));
  if (quotes !== null) out = withQuotes(out, quotes);
  return out;
}

/** Whether the first thing between marks is something somebody says. */
function speaks(text: string): boolean {
  const first = [...text.matchAll(SAID)][0];
  return first !== undefined && OPENS_SPEECH.test(untagged(text.slice(0, first.index)));
}

/**
 * The same sentence as the author would have punctuated it: `«Sì», disse` is
 * `Sì, disse`, and of the two stops that meet where a mark was one is enough.
 */
function withoutSpeechMarks(text: string): string {
  if (!speaks(text)) return text;
  return text.replace(SAID, (found: string, ...rest: unknown[]) => {
    const [angled, curly, low, straight, stop, at] = rest as [string?, string?, string?, string?, string?, number?];
    if (!GOES_ON.test(untagged(text.slice(0, at)))) return found;
    const said = (angled ?? curly ?? low ?? straight)!;
    if (stop === "" || /[?!…]$/.test(untagged(said))) return said;
    return `${said.replace(/(?<!\.)\.$|,$/, "")}${stop}`;
  });
}

function withApostrophe(text: string, mark: "'" | "’", language: string): string {
  const put = (found: string, at: number): string => inCode(text, at) ? found : mark;
  const cut = language === "it"
    ? text.replace(CUT, (found, _mark: string, at: number) => put(found, at))
    : text;
  return cut
    .replace(DECADE, (found, _mark: string, at: number) => put(found, at))
    .replace(INNER, (found, _mark: string, at: number) => put(found, at));
}

/** Whether the word around a position is written the way a program writes one. */
function inCode(text: string, at: number): boolean {
  const from = text.slice(0, at).search(/\S+$/);
  const rest = /^\S+/.exec(text.slice(at))?.[0] ?? "";
  const word = untagged((from === -1 ? "" : text.slice(from, at)) + rest)
    .replace(/^[([“"«]+|[)\].,;:!?…”"»]+$/g, "");
  return CODE_IN_TOKEN.test(word) || count(word, /['’]/g) > 1 && /'$|^'/.test(word)
    || /^[a-z]'[^aeiouhàèéìòù]*.*'$/i.test(word);
}

function withQuotes(text: string, family: QuoteFamily): string {
  const present = (Object.keys(MARKS) as QuoteFamily[])
    .filter((name) => MARKS[name].some((mark) => text.includes(mark)));
  if (present.length !== 1 || present[0] === family || CODE_IN_TEXT.test(untagged(text))) return text;

  const [opens, closes] = MARKS[present[0]!];
  const marks = [...text.matchAll(new RegExp(`[${opens}${closes}]`, "g"))];
  if (marks.length % 2 !== 0) return text;

  // Every pair has to look like one before any of them is touched: an opening
  // mark has nothing before it, a closing one nothing after.
  for (const [nth, mark] of marks.entries()) {
    const before = untagged(text.slice(0, mark.index)).at(-1) ?? " ";
    const after = untagged(text.slice(mark.index + 1)).at(0) ?? " ";
    const opening = nth % 2 === 0;
    if (mark[0] !== (opening ? opens : closes)) return text;
    if (opening ? !/[\s([—–‘'’/-]/.test(before) || /\s/.test(after)
      : /\s/.test(before) || /[\p{L}\p{N}]/u.test(after)) return text;
  }

  const [open, close] = MARKS[family];
  let nth = 0;
  return text.replace(new RegExp(`[${opens}${closes}]`, "g"), () => nth++ % 2 === 0 ? open : close);
}
