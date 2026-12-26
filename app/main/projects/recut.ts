import { readFile } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import {
  archiveCodeSurfaces, assertUtf8, extract, readEpub, readPackage, resolveHref,
} from "../../../core/epub/index.ts";
import { classifySystemError } from "../failure.ts";
import { isNav } from "./create.ts";

interface StaleRow {
  id: string;
  unit_id: string;
  doc: string;
  range_start: number;
  range_end: number;
  raw_text: string;
}

/**
 * Looks again at the units an earlier version did not know how to put back.
 *
 * The analysis happens once, when the book comes in, and its verdicts are
 * stored: a paragraph refused then stays refused after the reason is gone, and
 * takes the whole book with it at the gate. So before a run the refused ones,
 * and only those, are cut again from the same file.
 *
 * A unit is only ever replaced by itself — same id, same range, same bytes —
 * so every translation already held still describes what it was made from.
 * Nothing is read at all when no unit is waiting, which is nearly every book.
 */
export async function recutUnits(db: DatabaseSync, projectId: string): Promise<number> {
  const stale = db.prepare(`
    SELECT u.id, u.unit_id, d.zip_path AS doc, u.range_start, u.range_end, u.raw_text
      FROM unit u JOIN project_document d ON d.id = u.document_id
     WHERE u.project_id = ? AND u.state = 'uncomposable' AND u.reason = 'unsupported-content'
  `).all(projectId) as unknown as StaleRow[];
  if (stale.length === 0) return 0;

  const { workspace } = db.prepare("SELECT workspace_path AS workspace FROM project WHERE id = ?")
    .get(projectId) as { workspace: string };
  const path = `${workspace}/source.epub`;
  const epub = await readEpub(await readFile(path).catch((error: unknown) => {
    throw classifySystemError(error, { path });
  }));
  const pkg = readPackage(epub.entries);
  const nav = pkg.manifest.find(isNav);
  const navPath = nav === undefined ? null : resolveHref(pkg.path, nav.href).path;
  const codeSurfaces = archiveCodeSurfaces(epub.entries);

  const update = db.prepare(`
    UPDATE unit SET state = ?, reason = ?, source_text = ?, placeholders = ? WHERE id = ?
  `);
  let recut = 0;
  for (const doc of new Set(stale.map((row) => row.doc))) {
    const bytes = epub.get(doc);
    if (bytes === undefined) continue;
    const { units } = extract({
      source: assertUtf8(bytes, doc), doc, codeSurfaces, nav: doc === navPath,
    });
    const now = new Map(units.map((unit) => [unit.id, unit]));

    for (const row of stale) {
      const unit = now.get(row.unit_id);
      if (row.doc !== doc || unit === undefined || unit.state === "uncomposable") continue;
      if (unit.range[0] !== row.range_start || unit.range[1] !== row.range_end
        || unit.raw !== row.raw_text) continue;
      update.run(
        unit.state, unit.reason ?? null, unit.source,
        unit.placeholders === undefined ? null : JSON.stringify(unit.placeholders), row.id,
      );
      recut++;
    }
  }
  return recut;
}
