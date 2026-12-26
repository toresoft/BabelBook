import { looksLikeCode } from "../analyze/code-line.ts";

/**
 * Whether an answer is the paragraph it was given, still in its own language.
 *
 * `script.ts` says no count of characters tells Italian from Spanish, and that
 * holds: this does not guess what language a text is in. It is asked only
 * about an answer that came back word for word, and only whether what came
 * back is a sentence — because a name, a title, a reference and a line of code
 * are right to come back unchanged, and a sentence is not.
 *
 * What tells a sentence is its small words. Every language holds its phrases
 * together with a few dozen of them, and a title, a citation or a command uses
 * hardly any. Measured on sixteen translations from English: of a hundred and
 * sixty-three paragraphs one model had left alone and three others had
 * translated, it finds a hundred and forty-five, and in the other forty
 * thousand units it points at nine. It errs towards silence, because each
 * unit it names is asked for twice more, and is called untranslated if nothing
 * changes.
 */

/** A language this table does not know stands the check down, as in `script.ts`. */
const SMALL_WORDS: Record<string, string> = {
  en: "the of and to is was that with for you he she his her they this have not are were from what which"
    + " would their there your when it be as at by an on if but we my him them had has been will can could did"
    + " then who how about into than or our its a in i me so do no all some just like out up down over back"
    + " after before off only very more any one here where while because does too these those us am being",
  it: "il lo la gli le di che è un una per con non sono del della dei delle nel nella si più questo questa"
    + " quando suo sua ha alla da al dal dalla anche ma come se era mi ti ci io lui lei loro i e o a in su cui"
    + " essere hanno l dell all nell d c",
  fr: "le la les des du de un une et est dans que qui pour pas plus sur avec ce cette il elle nous vous ils"
    + " sont au aux par ne se sa son ses mais ou où était été être je tu leur comme l d qu n s c j en y",
  de: "der die das und ist nicht ein eine einen einem mit von zu den dem des auf für im sich auch es er sie"
    + " wir ich war sind als bei nach aus wie aber oder wenn wird werden hat haben zum zur noch nur in an so",
  es: "el la los las de del que y es en un una por con no se su para al lo como más pero sus le o este sí"
    + " porque esta entre cuando muy sin sobre también me hasta hay donde fue era son a yo mi ella",
  pt: "o a os as de do da dos das que e é em um uma por com não se seu sua para ao no na nos nas como mais"
    + " mas foi são está pelo pela também isso ele ela eu ou quando muito já era",
  nl: "de het een en van is dat niet in op te zijn voor met die hij zij er aan om ook als maar naar bij uit"
    + " door over wat dit deze worden werd heeft hebben had was je ik we nog dan zo haar",
  sv: "och att det som en ett är på för med av inte den till har de om var jag han hon men så från vid eller"
    + " när kan ska vi sig sin man blev hade i under över ut mig",
  pl: "i w na z się nie to do jest że o jak ale po co tak za od jego przez czy dla są był była było ich już"
    + " tylko ten ta które który oraz go mu a ja",
  ru: "и в не на что я с он как это по но они к у из за то все она так его от о же бы ты мы вы был была было"
    + " для или если мне их",
};

const primary = (language: string): string => language.split("-")[0]!.toLowerCase();

const known = new Map(Object.entries(SMALL_WORDS).map(([language, words]) =>
  [language, new Set(words.split(" "))] as const));

/** A compound is one word: `Human-in-the-loop` holds nothing together. */
const WORD = /[\p{L}\p{M}\p{N}]+(?:[-‐‑][\p{L}\p{M}\p{N}]+)*/gu;
const PLACEHOLDER = /<\/?\d+\/?>/g;
const ADDRESS = /\S+:\/\/\S+|\S+@\S+/g;
/** Marks a sentence hardly uses and code cannot do without. */
const CODE_MARKS = /[{}()[\];=<>$_\\/|`#*+&]/g;
/** A comment of a listing, with or without its line number in front. */
const COMMENT = /^\s*(?:\d{1,3}[.):]?\s*)?(?:\/\/|\/\*)/;
const YEAR = /\b(?:19|20)\d\d\b/;
/** What stands beside a year in a reference, and not beside one in a story. */
const REFERENCE = /\bet al\b|\bpp?\.|\barXiv\b|\bdoi\b|\bISBN\b|(?:^|[\s,(])\p{Lu}\.[\s,]/u;

const MIN_WORDS = 4;
const MIN_SMALL = 2;
const SMALL_SHARE = 0.25;
const PLAIN_SHARE = 0.5;
/** German writes every noun with a capital, so its sentences look like titles. */
const PLAIN_SHARE_DE = 0.2;
const CODE_SHARE = 0.05;

const bare = (text: string): string =>
  text.replace(PLACEHOLDER, "").replace(/\s+/g, " ").trim().toLowerCase();

export function leftInSource(
  source: string, answer: string, sourceLanguage: string, targetLanguage: string,
): boolean {
  if (primary(sourceLanguage) === primary(targetLanguage)) return false;
  const from = known.get(primary(sourceLanguage));
  if (from === undefined || bare(source) !== bare(answer)) return false;
  const into = known.get(primary(targetLanguage)) ?? new Set<string>();

  const text = answer.replace(PLACEHOLDER, " ").replace(ADDRESS, " ");
  if (YEAR.test(text) && (answer.includes("://") || REFERENCE.test(text))) return false;

  if (COMMENT.test(text) || looksLikeCode(answer)) return false;

  const words = text.match(WORD) ?? [];
  if (words.length < MIN_WORDS) return false;
  if ((text.match(CODE_MARKS)?.length ?? 0) / words.join("").length > CODE_SHARE) return false;

  let small = 0;
  let onlySource = 0;
  let onlyTarget = 0;
  let plain = 0;
  for (const word of words) {
    const low = word.toLowerCase();
    if (from.has(low)) {
      small++;
      if (!into.has(low)) onlySource++;
    } else {
      if (into.has(low)) onlyTarget++;
      // Titles, names and citations are made of capitals; a sentence has one.
      if (/^\p{Ll}/u.test(word)) plain++;
    }
  }

  // `onlySource` is what a text already in the target language does not have:
  // the two may share `a`, `in` and `come`, and share no more than those.
  return small >= MIN_SMALL && small / words.length >= SMALL_SHARE
    && onlySource > 0 && small > 2 * onlyTarget
    && plain / Math.max(1, words.length - small)
      >= (primary(sourceLanguage) === "de" ? PLAIN_SHARE_DE : PLAIN_SHARE);
}
