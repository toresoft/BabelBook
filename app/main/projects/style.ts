import type { BookStyle } from "../../../core/translate/style-choices.ts";

/**
 * The style as the project's row holds it.
 *
 * A row nobody can read is a row that says nothing: the style guides a
 * translation and is never a reason to refuse one.
 */
export function styleOf(json: string | null): BookStyle {
  if (json === null) return {};
  try {
    const held = JSON.parse(json) as unknown;
    return typeof held === "object" && held !== null ? held as BookStyle : {};
  } catch {
    return {};
  }
}
