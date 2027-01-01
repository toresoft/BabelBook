import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { readEpub } from "../../core/epub/index.ts";
import { buildEpub } from "../../core/test/corpus/build.ts";
// Node runs this file as plain ESM, which requires the attribute.
import it from "../locales/it.json" with { type: "json" };
import { mainWindow, seedProvider } from "./support.ts";

const label = (catalogue: unknown, path: string): string =>
  path.split(".").reduce<unknown>((at, key) => (at as Record<string, unknown>)[key], catalogue) as string;

/**
 * The two gates, opened and closed by hand.
 *
 * Everything else has been driven with auto-acceptance on, which walks past
 * exactly the part plan 5 exists for. This is the only test where a person
 * decides: the run stops, the screen shows what it is asking, the decision is
 * stored, and the machine moves because of it.
 */
interface Bridge {
  invoke(channel: string, payload: unknown): Promise<unknown>;
}

async function launch(userData: string, epub: string): Promise<{ app: ElectronApplication; window: Page }> {
  await seedProvider(userData);
  const app = await electron.launch({
    args: ["."],
    cwd: join(import.meta.dirname, ".."),
    env: {
      ...process.env,
      BABELBOOK_USER_DATA: userData,
      BABELBOOK_FAKE_BACKEND: "1",
      BABELBOOK_EPUB_FOR_TEST: epub,
    },
  });
  return { app, window: await mainWindow(app) };
}

async function projects(window: Page): Promise<Array<{ id: string; state: string }>> {
  return window.evaluate(() =>
    (window as unknown as { babelbook: Bridge }).babelbook.invoke("projects.list", {}));
}

async function until(window: Page, wanted: string): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 30_000) {
    const listed = await projects(window);
    if (listed[0]?.state === wanted) return;
    await window.waitForTimeout(50);
  }
  const seen = (await projects(window))[0]?.state;
  throw new Error(`the project never reached ${wanted}; it is ${seen}`);
}

test("a person walks the book through both gates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "babelbook-gates-"));
  const epub = join(dir, "book.epub");
  // Two names, twice each: extraction counts the book and never proposes a
  // phrase that occurs once, so a book without repetition opens an empty gate.
  await writeFile(epub, await buildEpub({
    title: "Gated", language: "en",
    documents: [{
      path: "OEBPS/c1.xhtml",
      xhtml: "<p>Frodo met Sam.</p><p>Sam followed Frodo.</p><pre>npm install foo</pre>",
    }],
  }));

  const { app, window } = await launch(dir, epub);
  await window.getByTestId("new-project").click();
  await window.getByTestId("choose-epub").click();
  await window.getByTestId("target-language").selectOption("it");
  // The default is now to walk past both gates, so this spec says out loud
  // what it needs: they are closed here, on this book, and nowhere else.
  await window.getByTestId("auto-terms").uncheck();
  await window.getByTestId("auto-exclusions").uncheck();
  await window.getByTestId("create").click();

  // Into the book's own screen, from the library.
  const tile = window.getByTestId("library").locator("li.tile").first();
  await expect(tile).toBeVisible();
  await tile.locator("a.tile__title").click();
  await expect(window.getByTestId("project")).toBeVisible();
  await expect(window.getByTestId("tab-terms")).toBeVisible();

  // The button exists because the machine says START is allowed.
  await window.getByTestId("project-start").click();

  // Both gates were closed on the form, so the run stops and asks. A gate that
  // shows an empty list has not asked anything, so the candidates are what
  // this assertion is about.
  await until(window, "waiting-terms");
  await expect(window.getByTestId("terms")).toBeVisible();
  const terms = window.getByTestId("terms").locator("tbody tr");
  await expect(terms.first()).toBeVisible();
  const waiting = await terms.count();

  // Approving is what the gate is for. Pressing "continue" without deciding
  // leaves every candidate pending, and pending terminology is dropped: the
  // run would proceed having been asked a question it never answered. So it
  // asks, and the focus is in the question: Escape is the way back from it.
  await window.getByTestId("approve-gate").click();
  await expect(window.getByTestId("ask")).toBeVisible();
  expect(await window.evaluate(() => document.activeElement?.closest("[data-testid=ask]") !== null)).toBe(true);
  await window.keyboard.press("Escape");
  await expect(window.getByTestId("ask")).toHaveCount(0);
  await expect(window.getByTestId("approve-gate")).toBeFocused();
  expect((await projects(window))[0]?.state).toBe("waiting-terms");

  // A verdict is stored as it is given, and the way back from it is too: what
  // the database holds is what the row says, with no second button to press.
  const verdicts = (): Record<string, number> => {
    const db = new DatabaseSync(join(dir, "babelbook.db"), { readOnly: true });
    try {
      return Object.fromEntries((db.prepare(
        "SELECT approval_state AS state, count(*) AS n FROM term GROUP BY approval_state",
      ).all() as unknown as Array<{ state: string; n: number }>).map((row) => [row.state, row.n]));
    } finally {
      db.close();
    }
  };
  const approve = terms.first().locator("button[data-testid^=approve-]");
  await approve.click();
  await expect(approve).toContainText(label(it, "terms.approved"));
  await expect.poll(verdicts).toEqual({ approved: 1, ...(waiting > 1 ? { pending: waiting - 1 } : {}) });
  await approve.click();
  await expect.poll(verdicts).toEqual({ pending: waiting });

  await window.getByTestId("approve-gate").click();
  await window.getByTestId("ask-approve").click();

  await until(window, "waiting-code");
  await expect(window.getByTestId("exclusions")).toBeVisible();
  await window.getByTestId("approve-exclusions").click();

  // And the decisions are what let it finish.
  await until(window, "done");
  await window.getByTestId("tab-report").click();
  await expect(window.getByTestId("status-complete")).toBeVisible();

  // The invariants are reported, and a check that did not run is not a pass.
  await expect(window.getByTestId("no-invariants")).toHaveCount(0);
  await expect(window.getByTestId("epubcheck-not-run")).toBeVisible();
  await expect(window.getByTestId("epubcheck-clean")).toHaveCount(0);

  await app.close();

  // The book is on disk, not merely declared.
  const projectsDir = join(dir, "projects");
  const [projectId] = await readdir(projectsDir);
  expect((await readdir(join(projectsDir, projectId!, "output"))).some((name) => name.endsWith(".it.epub")))
    .toBe(true);
});

test("editing a term after the run says what it would undo, then does it again", async () => {
  const dir = await mkdtemp(join(tmpdir(), "babelbook-invalidate-"));
  const epub = join(dir, "book.epub");
  await writeFile(epub, await buildEpub({
    title: "Rivendell Road", language: "en",
    // The same name opens both paragraphs: whichever passage the extraction
    // samples, it proposes this term, and it is in exactly two units. A
    // fixture where the word appeared once would make the expected count
    // depend on which sample the fake happened to see.
    documents: [{
      path: "OEBPS/c1.xhtml",
      xhtml: "<p>Rivendell was quiet that evening</p><p>Rivendell again, at dawn</p>",
    }],
  }));

  const { app, window } = await launch(dir, epub);
  await window.getByTestId("new-project").click();
  await window.getByTestId("choose-epub").click();
  await window.getByTestId("target-language").selectOption("it");
  // Closed here too. "Straight through both gates" means this test walks them
  // by hand rather than lingering at them — it still needs them to stop, and
  // a project is born walking past both.
  await window.getByTestId("auto-terms").uncheck();
  await window.getByTestId("auto-exclusions").uncheck();
  await window.getByTestId("create").click();

  const tile = window.getByTestId("library").locator("li.tile").first();
  await expect(tile).toBeVisible();
  await tile.locator("a.tile__title").click();
  await window.getByTestId("project-start").click();

  // Straight through both gates: this test is about what happens afterwards.
  await until(window, "waiting-terms");
  await window.getByTestId("approve-all").click();
  await expect(window.getByTestId("undo")).toBeVisible();
  await window.getByTestId("approve-gate").click();
  await until(window, "waiting-code");
  await window.getByTestId("approve-exclusions").click();
  await until(window, "done");

  // Now the terms are approved and the units are translated, so changing a
  // rendering costs something — and the screen has to say how much before it
  // spends it. The prototype threw the whole session away at this point and
  // the price arrived on the invoice.
  await window.getByTestId("tab-terms").click();
  // Named, not taken by position: the term that appears in both paragraphs is
  // the one whose count this test is about, and which row it lands in is an
  // ordering detail that would make the assertion lie if it changed.
  const rivendell = window.getByTestId("terms").locator("tbody tr")
    .filter({ has: window.locator("button[data-testid^=details-]", { hasText: /^Rivendell$/ }) })
    .first();
  await expect(rivendell).toBeVisible();
  await expect(rivendell).toContainText(label(it, "terms.occurrences").replace("{{count}}", "2"));

  // The rendering is changed where it is read, in the row itself.
  await rivendell.locator("select[data-testid^=rule-]").selectOption("must");

  const warning = window.getByTestId("invalidation");
  await expect(warning).toBeVisible();
  await expect(warning).toContainText("2");

  // Nothing here goes through a gate any more, so nothing offers to.
  await expect(window.getByTestId("approve-gate")).toHaveCount(0);

  // And then it is accepted, which is where this test used to stop and the
  // book used to break: the two translations went, nothing made them again,
  // and the next download put those paragraphs back in English.
  await window.getByTestId("confirm-invalidation").click();
  await expect(warning).toHaveCount(0);

  // Counted, because `done` is also where the book started from: it has to
  // have been entered a second time.
  const timesDone = (): number => {
    const db = new DatabaseSync(join(dir, "babelbook.db"), { readOnly: true });
    try {
      return (db.prepare(
        "SELECT count(*) AS n FROM project_state WHERE kind = 'project' AND name = 'done'",
      ).get() as { n: number }).n;
    } finally {
      db.close();
    }
  };
  await expect.poll(timesDone, { timeout: 30_000 }).toBe(2);

  const [projectId] = await readdir(join(dir, "projects"));
  const output = join(dir, "projects", projectId!, "output");
  const [produced] = await readdir(output);
  const chapter = (await readEpub(await readFile(join(output, produced!))))
    .get("OEBPS/c1.xhtml")!.toString("utf8");
  expect(chapter.match(/\[FAKE\]/g)).toHaveLength(2);

  await app.close();
});
