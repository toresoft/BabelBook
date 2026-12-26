/** The primary subtag: `it-CH` and `it` are one language for our purposes. */
function primary(tag: string): string {
  return tag.trim().split("-")[0]!.toLowerCase();
}

/**
 * Whether a book claims to be in the language it is going into already.
 *
 * Usually the claim is what is wrong: a tool wrote its own locale into the
 * package, and the text is in something else. Nothing downstream would notice
 * — the prompt says "from Italian into Italian" and the model does its best —
 * so it is worth a word before the money goes.
 *
 * Never a refusal. Rendering old prose into today's, or one side of an ocean
 * into the other, is a thing somebody may well want.
 */
export function sameLanguage(source: string | null, target: string): boolean {
  if (source === null || source.trim() === "") return false;
  return primary(source) === primary(target);
}
