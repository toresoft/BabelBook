import type { DatabaseSync } from "node:sqlite";
import { REASONING_LEVELS, type ReasoningLevel } from "../../shared/dto.ts";

/**
 * Whether the catalogue says this model can think at all.
 *
 * Absent, unreadable or false all mean no, for the same reason `structuredOf`
 * reads its own column that way: an unknown is not a permission.
 */
function declaresReasoning(capabilities: string | null): boolean {
  if (capabilities === null) return false;
  try {
    return (JSON.parse(capabilities) as { reasoning?: unknown }).reasoning === true;
  } catch {
    return false;
  }
}

/**
 * The reasoning a project actually runs under.
 *
 * Two facts, and the resolution between them. The project's own level is a
 * property of the book since 018 — one novel may want the model to think and
 * another not, and before this they had to agree. The model's capability is
 * the catalogue's, and it can change under a project that never moved: the
 * level outlives the model it was chosen for.
 *
 * Where the model does not declare reasoning, the answer is `off`. It has to
 * be, because this value goes into the cache key: a project recording `max`
 * for a word that was never sent anywhere would carry a different name for the
 * same work than an identical project that had always said `off`. That is how
 * a setting starts lying — it writes down something that did not happen.
 *
 * Resolved on the way out and never on the way in: the stored level is
 * untouched, so a project that returns to a thinking model finds again what it
 * had asked for. What the screens show is that stored choice, read straight
 * from the row; what a run obeys is this.
 */
export function reasoningOf(db: DatabaseSync, projectId: string): ReasoningLevel {
  const row = db.prepare(`
    SELECT p.reasoning_level AS level, pm.capabilities AS capabilities
      FROM project p
      LEFT JOIN provider_model pm
        ON pm.provider_id = p.provider_id AND pm.model_id = p.model_id
     WHERE p.id = ?
  `).get(projectId) as { level: string | null; capabilities: string | null } | undefined;
  if (row === undefined) return "off";

  const level = REASONING_LEVELS.includes(row.level as ReasoningLevel)
    ? row.level as ReasoningLevel
    : "off";
  if (level === "off") return "off";
  return declaresReasoning(row.capabilities) ? level : "off";
}
