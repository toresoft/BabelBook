import type { ProjectSummary } from "../../../../shared/dto.js";
import { sameLanguage } from "../../../../shared/languages.js";
import type { IpcService } from "./ipc.service";

/**
 * The question worth asking before a book starts costing money, if there is one.
 *
 * Here and not in either screen, because two of them start a run — the shelf
 * and the book's own — and the shelf does it without ever showing the warning
 * the other one carries.
 *
 * Only while nothing is translated: whoever let the first unit through has
 * answered already, and a question repeated at every resume teaches people to
 * click through the ones that matter.
 */
export async function mayStart(
  ipc: IpcService,
  project: Pick<ProjectSummary, "title" | "sourceLanguage" | "targetLanguage" | "progress">,
  uiLanguage: string,
): Promise<boolean> {
  const { title, sourceLanguage, targetLanguage, progress } = project;
  if (progress.done > 0 || !sameLanguage(sourceLanguage, targetLanguage)) return true;

  const { confirmed } = await ipc.invoke("ui.confirm", {
    kind: "sameLanguage",
    detail: {
      title,
      language: new Intl.DisplayNames([uiLanguage], { type: "language" }).of(targetLanguage) ?? targetLanguage,
    },
  });
  return confirmed;
}
