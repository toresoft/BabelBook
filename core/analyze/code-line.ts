/**
 * Whether a whole paragraph has the shape of a line of code.
 *
 * Some books set a listing one line to a paragraph, in the same `<p>` as their
 * prose and under class names that say nothing. No element and no stylesheet
 * gives it away, so the only witness left was a model — and a model alone is
 * not enough to exclude anything: on one book it suspected 278 units and 277
 * of them were prose.
 *
 * This is the second witness. It reads the text and nothing else, and it is
 * strict: measured on sixteen real translations, it mistakes for code one
 * paragraph of prose in two thousand, before the model is even asked. What it
 * misses goes to the translator with the suspicion, as before.
 */

const PLACEHOLDER = /<\/?\d+\/?>/g;
/** The number or the bullet a printed listing puts in front of its lines. */
const MARGIN = /^(?:\d{1,3}[.):]?\s+|\d{1,3}\.|[•▪➢]\s*)/;
/** A slot in a message template: the words around it are the reader's. */
const SLOT = /\{\{.*?\}\}/g;
/** Letters only, with the punctuation prose hangs on them. */
const PLAIN = /^[("'“‘«]*\p{L}[\p{L}\p{M}'’‑-]*[.,;:!?)"'”’»…]*$/u;
const CAMEL = /\p{Ll}\p{Lu}/u;

const COMMAND = new RegExp(
  "^(?:npm|npx|yarn|pnpm|pip3?|python3?|node|git|docker(?:-compose)?|cd|mkdir|touch|curl|wget|brew"
  + "|apt(?:-get)?|sudo|ng|cargo|composer|php|kubectl|helm|uv|poetry|pytest|tsc|deno|bun)\\s+\\S",
);
const COMMAND_WORDS = 12;

const SHAPES: readonly RegExp[] = [
  // Ends the way a statement or a block ends, and no sentence does.
  /(?:[{}]|[)\]}][,;]|=>|[([])$/,
  /[=(){}'"`[\]$_].*;$|\w\.\w.*;$|^[\w$.]+;$/,
  /^[)\]}]/,
  // Markup, from its first bracket to its last.
  /^<\/?[A-Za-z][^<>]*>?$|^<.*>$/,
  /^[$>%]\s+[\w./]/,
  /^@[A-Za-z]\w*\s*\(/,
  /^(?:import|export|const|let|var|function|class|interface|type|enum|return|if|else|elif|for|while|switch|case|try|catch|def|from|async|await|public|private|protected|static|new|throw|with|lambda|print)\b.*[={}()'"`:;]/,
  /^(?:import|const|let|var|return|throw|yield|await|using|namespace)\s+[\w$.]+;?$/,
  /^(?:SELECT|INSERT INTO|UPDATE|DELETE FROM|CREATE TABLE|ALTER TABLE|DROP)\b/,
  // `key: value` and `name = value`, the key written as a program writes one.
  /^(?:"[^"]+"|'[^']+'|[a-z_$][\w$-]*)\s*:\s*(?:["'`[{(]|\d|true\b|false\b|null\b|None\b)/,
  /^[a-z_$][\w$.[\]'"]*(?:\s*:\s*[\w<>[\]|]+)?\s*[+\-*]?=\s*\S/,
  /^[\w$]+(?:\.[\w$]+)*\([^)]*\)?(?:\.\w+\(.*)?,?$/,
  /^[a-z_$][\w$]*(?:\.[\w$]+)+$/,
];

/** A key and one whole string: however long the string reads, the line is not a sentence. */
const STRING_ENTRY = /^(?:"[^"]+"|'[^']+'|[a-z_$][\w$-]*)\s*[:=]\s*(["'`]).*\1[,;]?$/;

/** From this many words up, a line that reads as a sentence is taken for one. */
const SENTENCE_WORDS = 7;
const SENTENCE_SHARE = 0.7;

export function looksLikeCode(source: string): boolean {
  const line = source.replace(PLACEHOLDER, "").replace(/\s+/g, " ").trim().replace(MARGIN, "");
  if (line === "") return false;

  const text = line.replace(SLOT, "").trim();
  // Nothing but slots, quotes and commas: an expression, with nobody's words in it.
  if (!/[\p{L}\p{N}]/u.test(text)) return text !== line || /[{}()[\];]/.test(text);

  const words = text.split(" ");
  if (COMMAND.test(text) && words.length <= COMMAND_WORDS && !/[.!?]$/.test(text)) return true;
  if (STRING_ENTRY.test(text)) return true;
  if (!SHAPES.some((shape) => shape.test(text))) return false;

  if (text.startsWith("<") || words.length < SENTENCE_WORDS) return true;
  const plain = words.filter((word) => PLAIN.test(word) && !CAMEL.test(word)).length;
  return plain / words.length <= SENTENCE_SHARE;
}
