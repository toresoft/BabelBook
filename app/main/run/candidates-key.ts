import { createHash } from "node:crypto";
import { CANDIDATES_VERSION } from "../../../core/translate/versions.ts";

/**
 * The key the candidate report is kept under: the run's key, plus this pass's
 * own version.
 *
 * The same reasoning as `codeIndexKey`, and the same reason it is not in the
 * shared key: the terminology was produced by a different question from the
 * translation, and correcting that question must not throw away a translated
 * book. `project_phase_result` already keys a checkpoint per phase, so raising
 * the version re-asks about the terms and nothing else.
 */
export function candidatesKey(cacheKey: string, version: number = CANDIDATES_VERSION): string {
  return createHash("sha256").update(`candidates ${version} ${cacheKey}`).digest("hex");
}
