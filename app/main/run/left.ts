import type { DatabaseSync } from "node:sqlite";
import { leftInSource } from "../../../core/translate/leftover.ts";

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

/**
 * The ones that can be asked for again without spoiling the rest.
 *
 * None, once the destination has changed: the book is written in the old
 * language, and these would come back in the new one.
 */
export function unitsToRetry(db: DatabaseSync, projectId: string): string[] {
  const moved = db.prepare(`
    SELECT 1 FROM project
     WHERE id = ? AND json_extract(cache_contract, '$[3]') <> target_language
  `).get(projectId);
  return moved === undefined ? unitsLeft(db, projectId).map((unit) => unit.unitId) : [];
}
