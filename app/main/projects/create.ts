import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  archiveCodeSurfaces, assertUtf8, declaredType, detectLayout, extract, hasOverlays, MIMETYPE_BYTES,
  readEpub, readPackage, resolveHref,
  type TranslationUnit,
} from "../../../core/epub/index.ts";
import type { CreatedProject, CreateProjectRequest as CreateInput } from "../../shared/dto.ts";
import { coverUrl } from "../protocol.ts";
import { enterState, leaveState } from "../run/states.ts";
import { assertProviderChosen } from "./provider.ts";
import { createWorkspace, copySource, deleteWorkspace, extractCover, type Workspace } from "../workspace.ts";
import { BabelError } from "../../../core/errors.ts";

export type { CreatedProject, CreateProjectRequest as CreateInput } from "../../shared/dto.ts";

/**
 * A file we recognise and do not handle.
 *
 * Naming the format is the whole point: "this is not an EPUB" tells the user
 * nothing they can act on, while "this is a MOBI, babelBook only handles EPUB"
 * tells them to convert it.
 */
export class UnsupportedFormatError extends BabelError {
  readonly format: string;

  constructor(format: string) {
    // `input`: no retry produces an EPUB from a MOBI. The format travels in
    // `detail`, which is the only way a field reaches the window — the bridge
    // deliberately copies nothing off an error it did not build.
    super(`UNSUPPORTED_FORMAT: ${format}`, {
      code: "UNSUPPORTED_FORMAT", fault: "input", detail: { format },
    });
    this.name = "UnsupportedFormatError";
    this.format = format;
  }
}

const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

/** What the file says it is: its first bytes, and for a zip what it declares inside. */
async function identify(file: Buffer): Promise<"epub" | string> {
  const head = file.subarray(0, 1024);
  const ascii = head.subarray(0, 64).toString("latin1");

  if (ascii.startsWith("BOOKMOBI") || head.subarray(60, 68).toString("latin1") === "BOOKMOBI") {
    return "MOBI";
  }
  if (ascii.startsWith("TPZ")) return "Topaz";
  if (ascii.startsWith("%PDF")) return "PDF";
  if (ascii.startsWith("{\\rtf")) return "RTF";

  if (head.subarray(0, 4).equals(ZIP)) {
    // A zip is an EPUB only if it says so. Anything else that happens to be a
    // zip — an office document, a folder someone compressed — is not this
    // tool's job. OCF wants the declaration first and uncompressed, where these
    // bytes would show it; a book packed otherwise still makes it, further in.
    const declared = ascii.includes(`mimetype${MIMETYPE_BYTES}`) || await declaredType(file) === MIMETYPE_BYTES;
    return declared ? "epub" : "ZIP";
  }
  return "unknown";
}

const WORD = /\p{L}[\p{L}\p{M}'’-]*/gu;

function countWords(units: TranslationUnit[]): number {
  return units.reduce((total, unit) => total + (unit.source.match(WORD)?.length ?? 0), 0);
}

/** A tag we can act on. `und` and `mul` are well-formed and say nothing. */
function usableLanguage(tag: string): string | null {
  const primary = tag.trim().split("-")[0]?.toLowerCase() ?? "";
  if (!/^[a-z]{2,3}$/.test(primary) || primary === "und" || primary === "mul") return null;
  return primary;
}

/**
 * A book, read into a project — locally, and without spending anything.
 *
 * Every step here is deterministic: the archive, the package, the layout, the
 * units and their states all come from the file itself. That is deliberate.
 * The counts it produces are what the interface shows the user *before* asking
 * them to pay for a translation — nothing here calls a model. What it does
 * require is that a model has been *chosen*: a project with no provider is a
 * book nobody can translate, and the library refuses to offer one.
 *
 * Either all of it lands or none of it does. A half-ingested project is worse
 * than no project: the library shows it, and it does not work.
 */
/**
 * The two media types that carry prose, and no others.
 *
 * EPUB 3 asks for `application/xhtml+xml`. `text/html` is not conforming and
 * is nevertheless everywhere: ebooklib writes it, and the documents behind it
 * are well-formed XHTML that every reader opens. Refusing it is refusing the
 * book, silently, which is what used to happen.
 */
const CONTENT_TYPES = new Set(["application/xhtml+xml", "text/html"]);

export function isNav(item: { properties?: string }): boolean {
  return (item.properties ?? "").split(/\s+/).includes("nav");
}

export async function createProject(
  db: DatabaseSync,
  base: string,
  input: CreateInput,
): Promise<CreatedProject> {
  // Before the file is read and long before the workspace exists: a refusal
  // that had already copied an EPUB would leave a directory nobody owns.
  assertProviderChosen(db, input.providerId, input.modelId);

  const analysisStartedAt = new Date().toISOString();
  const format = await identify(await readFile(input.epubPath));
  if (format !== "epub") throw new UnsupportedFormatError(format);

  const projectId = randomUUID();
  let workspace: Workspace | null = null;

  try {
    workspace = await createWorkspace(base, projectId);
    const { sha256 } = await copySource(workspace, input.epubPath);

    const epub = await readEpub(await readFile(workspace.source));
    const pkg = readPackage(epub.entries);
    const layout = detectLayout(pkg);
    const overlays = hasOverlays(epub.entries);
    const surfaces = archiveCodeSurfaces(epub.entries);
    const cover = await extractCover(workspace, epub.entries, pkg);
    const coverFile = cover === null ? null : basename(cover);

    const declaredLanguage = usableLanguage(pkg.language);
    const sourceLanguage = input.sourceLanguage ?? declaredLanguage;

    const documents: Array<{
      id: string; path: string; order: number; units: TranslationUnit[]; nav: boolean;
    }> = [];
    const byState: Record<string, number> = {};
    let skipped = 0;
    /** Documents the manifest called `text/html`: read, and worth writing down. */
    let looseType = 0;

    // The spine is the reading order, and the reading order is the book. The
    // manifest also holds things no reader ever opens, and translating one of
    // those spends money on a page nobody sees. Walking the spine also makes it
    // possible to say what was left out, because there is a list to leave
    // something out of.
    //
    // The navigation document is the one exception, and it is taken whether or
    // not the spine names it: every reader shows it as the table of contents,
    // so a book whose nav sat outside the reading order would be read in
    // Italian from a contents page still in English.
    const inManifest = new Map(pkg.manifest.map((item) => [item.id, item]));

    const chosen = pkg.spine
      .map((entry) => inManifest.get(entry.idref))
      .filter((item): item is NonNullable<typeof item> => item !== undefined);
    const nav = pkg.manifest.find(isNav);
    if (nav !== undefined && !chosen.some((item) => item.id === nav.id)) chosen.push(nav);

    const inSpine = chosen;

    inSpine.forEach((item, order) => {
      // Both types carry prose, and only these two do. EPUB 3 asks for the
      // first; the second is what ebooklib writes, and a good share of the
      // books that exist were made by ebooklib. Taking only the conforming one
      // meant a whole book could be read, analysed, translated and composed
      // without a single one of its chapters ever being looked at.
      if (!CONTENT_TYPES.has(item.mediaType)) {
        skipped++;
        return;
      }
      if (item.mediaType === "text/html") looseType++;

      const { path } = resolveHref(pkg.path, item.href);
      const bytes = epub.get(path);
      if (bytes === undefined) {
        skipped++;
        return;
      }

      let source: string;
      try {
        source = assertUtf8(bytes, path);
      } catch {
        // Never guessed at. A document in an unknown encoding is counted and
        // left alone; inventing an encoding would corrupt a chapter quietly.
        skipped++;
        return;
      }

      const { units } = extract({ source, doc: path, codeSurfaces: surfaces, nav: isNav(item) });
      for (const unit of units) byState[unit.state] = (byState[unit.state] ?? 0) + 1;

      documents.push({ id: randomUUID(), path, order, units, nav: isNav(item) });
    });

    const allUnits = documents.flatMap((document) => document.units);
    const isWorkUnit = (unit: TranslationUnit): boolean =>
      unit.state === "translate" || unit.state === "maybe-code";
    const work = allUnits.filter(isWorkUnit);

    // Refused at the door, before a row exists. A project that can translate
    // nothing is not a project: it would sit in the library looking ready, run
    // to `done` without asking a model anything, and write out a copy of the
    // book it was given. That is what happened to a book whose chapters were
    // all dropped by a media type, and the only reason it took a whole run to
    // notice is that nothing here said no.
    //
    // The contents page does not count towards it. A table of contents is a
    // list of the chapters, so a book made entirely of images still has one,
    // and counting it would keep the door open for exactly the books this is
    // here to turn away.
    const content = documents
      .filter((document) => !document.nav)
      .flatMap((document) => document.units)
      .filter(isWorkUnit);

    if (content.length === 0) {
      throw new BabelError("this book has nothing that can be translated", {
        code: "NO_TRANSLATABLE_CONTENT",
        fault: "input",
        detail: { documents: documents.length, units: allUnits.length, skipped },
      });
    }

    db.exec("BEGIN");
    try {
      db.prepare(`
        INSERT INTO project (
          id, filename, title, author, workspace_path, source_sha256, created_at,
          description, source_language, target_language, provider_id, model_id,
          state, layout, has_overlays, cover_file
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        projectId, input.epubPath.split("/").pop() ?? "book.epub", pkg.title, pkg.author ?? null,
        workspace.root, sha256, new Date().toISOString(), input.description ?? null,
        sourceLanguage, input.targetLanguage, input.providerId, input.modelId,
        sourceLanguage === null ? "needs-language" : "ready", layout.book, overlays ? 1 : 0,
        coverFile,
      );

      const insertDocument = db.prepare(
        "INSERT INTO project_document (id, project_id, zip_path, spine_order) VALUES (?,?,?,?)",
      );
      const insertUnit = db.prepare(`
        INSERT INTO unit (
          id, project_id, document_id, ordinal, unit_id, kind,
          range_start, range_end, state, source_text, raw_text, placeholders, reason, owner_unit_id,
          element, class_name
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `);

      for (const document of documents) {
        insertDocument.run(document.id, projectId, document.path, document.order);
        for (const unit of document.units) {
          insertUnit.run(
            randomUUID(), projectId, document.id, unit.ordinal, unit.id, unit.kind,
            unit.range[0], unit.range[1], unit.state, unit.source, unit.raw,
            unit.placeholders === undefined ? null : JSON.stringify(unit.placeholders),
            unit.reason ?? null, unit.owner ?? null,
            unit.element ?? null, unit.className ?? null,
          );
        }
      }

      // The analysis is a phase like the others; it just happens before any
      // run exists, and the units are what it produced.
      enterState(db, {
        projectId, kind: "phase", name: "analyze", enteredAt: analysisStartedAt,
      });
      leaveState(db, {
        projectId, kind: "phase", outcome: "done",
        info: { documents: documents.length, units: allUnits.length, skipped },
      });
      enterState(db, {
        projectId, kind: "project",
        name: sourceLanguage === null ? "needs-language" : "ready",
      });

      if (skipped > 0 || looseType > 0) {
        db.prepare(`
          INSERT INTO run (id, project_id, phase, started_at) VALUES (?,?,'ingest',?)
        `).run(projectId, projectId, new Date().toISOString());
      }
      if (skipped > 0) {
        db.prepare(`
          INSERT INTO run_event (id, run_id, at, code, severity, payload_json)
          VALUES (?,?,?,'document-skipped','degradation',?)
        `).run(randomUUID(), projectId, new Date().toISOString(), JSON.stringify({ documents: skipped }));
      }
      // Read, not refused — and still written down. It explains a later
      // epubcheck complaint that is the book's and not ours, and it is the one
      // trace of the thing that once made a whole book invisible.
      if (looseType > 0) {
        db.prepare(`
          INSERT INTO run_event (id, run_id, at, code, severity, payload_json)
          VALUES (?,?,?,'html-media-type','info',?)
        `).run(randomUUID(), projectId, new Date().toISOString(), JSON.stringify({ documents: looseType }));
      }

      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    return {
      id: projectId,
      title: pkg.title,
      ...(pkg.author === undefined ? {} : { author: pkg.author }),
      coverPath: coverFile === null ? null : coverUrl(projectId, coverFile),
      declaredLanguage,
      documents: documents.length,
      units: { total: allUnits.length, work: work.length, byState },
      words: countWords(work),
      layout: {
        book: layout.book,
        prePaginated: layout.prePaginated,
        documents: Object.keys(layout.byDocument).length,
      },
      hasOverlays: overlays,
    };
  } catch (error) {
    if (workspace !== null) await deleteWorkspace(workspace, {});
    throw error;
  }
}
