import { decodeEntities, escapeText } from "../../../core/epub/index.ts";

/**
 * A unit as a person reads it on screen.
 *
 * Never as HTML. The result goes into a text node in the window, so a book
 * that contains markup shows its markup rather than running it.
 */
export function displayText(rawText: string | null, sourceText: string): string {
  if (rawText === null) return sourceText;
  // A CDATA section is words in another wrapping, not a tag: taken for one, it
  // would leave the paragraph on screen with a hole where the words were.
  const withoutTags = rawText.replace(/<!\[CDATA\[([\s\S]*?)\]\]>|<[^>]*>/g,
    (_markup, words: string | undefined) => words === undefined ? "" : escapeText(words));
  return decodeEntities(withoutTags).replace(/\r\n/g, "\n").trim();
}
