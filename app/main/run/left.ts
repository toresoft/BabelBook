import type { DatabaseSync } from "node:sqlite";
import { leftInSource } from "../../../core/translate/leftover.ts";
import { misplaced } from "../../../core/translate/misplaced.ts";
import type { BookStyle } from "../../../core/translate/style-choices.ts";
import { strayed } from "../../../core/translate/tense.ts";
import type { RetryKind } from "../../shared/dto.ts";

export interface UnitLeft {
  unitId: string;
  raw: string | null;
  source: string;
}

interface Candidate extends UnitLeft {
  text: string | null;
  outcome: string | null;
  sourceLanguage: string | null;
  targetLanguage: string;
}

/**
 * The paragraphs the book still carries in the language it came from.
 *
 * Read from the translations held and never from the events of a run: an event
 * says what happened that day, and a book whose missing paragraph was
 * translated since would go on being short of it.
 *
 * A unit nobody has translated is left behind only once the book is being
 * written or has been. Before that it is simply further on.
 */
export function unitsLeft(db: DatabaseSync, projectId: string): UnitLeft[] {
  const rows = db.prepare(`
    SELECT u.unit_id AS unitId, u.raw_text AS raw, u.source_text AS source,
           t.text, t.outcome,
           p.source_language AS sourceLanguage, p.target_language AS targetLanguage
      FROM unit u
      JOIN project p ON p.id = u.project_id
      JOIN project_document d ON d.id = u.document_id
      LEFT JOIN translation t ON t.unit_id = u.id AND t.cache_key = p.cache_key
     WHERE u.project_id = ?
       AND coalesce(u.forced_state, u.state) IN ('translate', 'maybe-code')
       AND (t.outcome = 'fell-back'
            OR (t.id IS NULL AND p.state IN ('composing', 'done', 'incomplete'))
            -- What may be code is allowed to come back as it was.
            OR (t.outcome = 'identical' AND coalesce(u.forced_state, u.state) = 'translate'))
     ORDER BY d.spine_order, u.ordinal
  `).all(projectId) as unknown as Candidate[];

  return rows
    .filter((row) => row.outcome !== "identical" || (row.sourceLanguage !== null
      && leftInSource(row.source, row.text ?? "", row.sourceLanguage, row.targetLanguage)))
    .map(({ unitId, raw, source }) => ({ unitId, raw, source }));
}

export interface UnitDoubted extends UnitLeft {
  text: string;
}

/**
 * The paragraphs whose translation looks like another one's, or like half of
 * it, or that tell the story in another past than the rest.
 *
 * Looked for in the finished book although every answer was looked at when it
 * came: a book translated by an earlier version never was, and one answer
 * could not see where it met the next.
 */
export function unitsDoubted(db: DatabaseSync, projectId: string): UnitDoubted[] {
  const rows = db.prepare(`
    SELECT u.unit_id AS id, d.id AS doc, u.raw_text AS raw, u.source_text AS source,
           -- One nobody translated stands between its neighbours all the same.
           CASE WHEN t.outcome = 'translated' THEN t.text ELSE u.source_text END AS text,
           p.source_language AS sourceLanguage, p.target_language AS targetLanguage, p.style
      FROM unit u
      JOIN project p ON p.id = u.project_id
      JOIN project_document d ON d.id = u.document_id
      LEFT JOIN translation t ON t.unit_id = u.id AND t.cache_key = p.cache_key
     WHERE u.project_id = ?
       AND coalesce(u.forced_state, u.state) IN ('translate', 'maybe-code')
     ORDER BY d.spine_order, u.ordinal
  `).all(projectId) as unknown as Array<{
    id: string; doc: string; raw: string | null; source: string; text: string;
    sourceLanguage: string | null; targetLanguage: string; style: string | null;
  }>;
  if (rows.length === 0) return [];

  const { sourceLanguage, targetLanguage, style } = rows[0]!;
  const past = style === null ? undefined : (JSON.parse(style) as BookStyle).past;
  const doubted = new Set([
    ...misplaced(rows, sourceLanguage, targetLanguage).keys(),
    ...strayed(rows.filter((row) => row.text !== row.source), past, targetLanguage),
  ]);
  return rows.filter((row) => doubted.has(row.id))
    .map(({ id, raw, source, text }) => ({ unitId: id, raw, source, text }));
}

/**
 * The ones that can be asked for again without spoiling the rest.
 *
 * None, once the destination has changed: the book is written in the old
 * language, and these would come back in the new one.
 */
export function unitsToRetry(db: DatabaseSync, projectId: string, which: RetryKind): string[] {
  const moved = db.prepare(`
    SELECT 1 FROM project
     WHERE id = ? AND json_extract(cache_contract, '$[3]') <> target_language
  `).get(projectId);
  if (moved !== undefined) return [];
  const units = which === "leftover" ? unitsLeft(db, projectId) : unitsDoubted(db, projectId);
  return units.map((unit) => unit.unitId);
}
