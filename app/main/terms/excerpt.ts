import { findMention } from "../../../core/translate/mentions.ts";
import type { TermExcerpt } from "../../shared/dto.ts";

/** Under this a sentence says too little to judge a word by: «Call me Ishmael.» */
const SHORT = 40;
/** Over this it is a paragraph again, and the row stops being a row. */
const LONG = 160;

const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });

/** The paragraph without the numbered placeholders its inline markup was masked with. */
export function plainText(source: string): string {
  return source.replace(/<\/?\d+\/?>/g, "").replace(/\s+/g, " ").trim();
}

/** The last `length` characters of a text, from the start of a word, and a mark where it was cut. */
function tail(text: string, length: number): string {
  if (text.length <= length) return text;
  const cut = text.slice(text.length - length);
  // No space at all is a script that writes none, and there any place will do.
  return `…${cut.slice(cut.indexOf(" ") + 1)}`;
}

function head(text: string, length: number): string {
  if (text.length <= length) return text;
  const cut = text.slice(0, length);
  const space = cut.lastIndexOf(" ");
  return `${space === -1 ? cut : cut.slice(0, space)}…`;
}

/**
 * The sentence a term is in, cut around the term.
 *
 * The extraction keeps the whole paragraph, because that is what it read. A
 * reader deciding about a word wants the sentence, and wants to find the word
 * in it without reading it twice.
 */
export function excerptOf(context: string | null, term: string): TermExcerpt | null {
  const text = plainText(context ?? "");
  if (text === "") return null;

  const found = findMention(text, term);
  if (found === null) return { before: head(text, LONG), term: "", after: "" };

  const parts = [...sentences.segment(text)].map((part) => ({
    start: part.index, end: part.index + part.segment.length,
  }));
  // A term with a full stop in it may straddle two: from the sentence it
  // starts in to the one it ends in.
  let first = parts.findIndex((part) => found.start < part.end);
  let last = parts.findIndex((part) => found.end <= part.end);
  while (parts[last]!.end - parts[first]!.start < SHORT && (first > 0 || last < parts.length - 1)) {
    if (last < parts.length - 1) last++;
    else first--;
  }

  const before = text.slice(parts[first]!.start, found.start).trimStart();
  const after = text.slice(found.end, parts[last]!.end).trimEnd();
  const written = text.slice(found.start, found.end);
  const room = Math.max(0, LONG - written.length);
  if (before.length + after.length <= room) return { before, term: written, after };

  // Half each, and whatever one side does not need goes to the other.
  const half = Math.floor(room / 2);
  const left = Math.max(half, room - after.length);
  const right = Math.max(half, room - before.length);
  return { before: tail(before, left), term: written, after: head(after, right) };
}
