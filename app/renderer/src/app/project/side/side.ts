import {
  ChangeDetectionStrategy, Component, computed, effect, inject, input, OnDestroy, output, signal,
} from "@angular/core";
import { NgTemplateOutlet } from "@angular/common";
import { TranslocoDirective, TranslocoService } from "@jsverse/transloco";
import type { IpcFailure, LogLine, ProjectDetail, RetryKind } from "../../../../../shared/dto.js";
import { sameLanguage } from "../../../../../shared/languages.js";
import { styleLabels } from "../../../../../shared/style.js";
import { IpcService } from "../../core/ipc.service";
import { between, spell } from "../../core/durations";
import { tell } from "../../core/failure";
import { tone as toneOf, type Tone } from "../../core/tones";
import { Detail } from "../detail";
import { ProgressPanel } from "./progress-panel";
import { ProjectSettings } from "./project-settings";

/** The event names `primary()` can hand back, and the testid each one carries. */
const ACTION_TESTIDS = { START: "project-start", PAUSE: "project-pause" } as const;

/** One card of the things worth knowing before spending. */
interface AlertCard {
  kind: "stopped" | "leftover" | "doubtful" | "language" | "layout" | "overlays" | "description";
  testid: string;
  tone: "danger" | "warning" | "muted";
}

/** The card's title, keyed by catalogue; the stopped card carries two, by state. */
const ALERT_TITLES: Record<Exclude<AlertCard["kind"], "stopped">, string> = {
  leftover: "alerts.leftover",
  doubtful: "alerts.doubtful",
  language: "alerts.sameLanguage",
  layout: "alerts.layout",
  overlays: "alerts.overlays",
  description: "alerts.noDescription",
};

/**
 * The book, beside the work.
 *
 * What used to be a header above the tabs: it scrolled away with the list and
 * was gone exactly when a long list made it worth having. Here it stays put,
 * whichever tab is open.
 *
 * It asks nothing of the main process: the project arrives already loaded, and
 * the acts are handed back to the screen that owns them.
 */
@Component({
  selector: "bb-side",
  standalone: true,
  imports: [Detail, NgTemplateOutlet, ProgressPanel, ProjectSettings, TranslocoDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./side.html",
  styleUrls: ["../list.css", "./side.css", "./side-terms.css"],
})
export class Side implements OnDestroy {
  readonly project = input.required<ProjectDetail>();

  /**
   * Whether a download asked for is still being answered.
   *
   * The screen that owns the call sets it: composing rewrites the whole EPUB
   * and runs EPUBCheck over it, and a button that looks idle for those
   * seconds gets pressed again.
   */
  readonly downloading = input(false);

  /**
   * Whether the run is stopped at the terms.
   *
   * The screen has one thing to ask there, and the column beside it steps
   * back: nothing in it is the loud act, and where the run has got to comes
   * before what the book is.
   */
  readonly atTerms = computed(() => this.project().state === "waiting-terms");

  readonly start = output<void>();
  /** Asks again for the paragraphs a finished book was left without, or has in doubt. */
  readonly retry = output<RetryKind>();
  readonly pause = output<void>();
  readonly download = output<void>();
  readonly remove = output<void>();

  /** Whether the description dialog is open; the description itself stays on `project()`. */
  readonly descriptionOpen = signal(false);

  /** Whether the edit dialog is open. */
  readonly editOpen = signal(false);

  /** Which of the panel's two cards is showing; the reader's choice, kept where it was made. */
  readonly panel = signal<"progress" | "log">("progress");

  /** The last run's story, read when its tab is the one open. */
  readonly log = signal<LogLine[]>([]);

  /** Which of the log's two faces is showing: the curated one, or the raw one it is made from. */
  readonly view = signal<"log" | "raw">("log");

  /** The raw diagnostic lines, asked for only when the raw view is the one showing. */
  readonly raw = signal<string[]>([]);

  /** The folder the raw lines were read from, empty until it is known. */
  readonly rawPath = signal<string>("");

  /** Whether the raw view lets the `debug` lines through. */
  readonly showDebug = signal(false);

  /** The raw lines the filter lets through, newest last, as they were written. */
  readonly rawLines = computed(() => this.raw().filter((line) => {
    if (this.showDebug()) return true;
    try {
      return (JSON.parse(line) as { level?: string }).level !== "debug";
    } catch {
      return true;
    }
  }));

  #transloco = inject(TranslocoService);
  #ipc = inject(IpcService);
  #off: Array<() => void> = [];
  #beat: ReturnType<typeof setTimeout> | null = null;
  #pending = false;

  constructor() {
    // The log is the one thing the column does not arrive with: it asks for
    // it when its tab opens, and again whenever the project says something
    // changed — a run reports far oftener than an eye reads.
    effect(() => {
      if (this.panel() === "log") void this.#loadLog();
    });
    this.#off.push(this.#ipc.on("project.changed", (changed) => {
      if (changed.id === this.project().id && this.panel() === "log") this.#soon();
    }));
  }

  ngOnDestroy(): void {
    for (const off of this.#off) off();
    if (this.#beat !== null) clearTimeout(this.#beat);
  }

  /** True when the machine would accept this event right now. */
  can(action: string): boolean {
    return this.project().actions.includes(action);
  }

  /**
   * Editing is refused only while the engine is actually alive.
   *
   * A suspended run — paused, or stopped at a gate — is exactly when someone
   * changes their mind about the model, so the button stays on there. What
   * protects the work already done is the confirmation inside the dialog, not
   * a button that is off.
   */
  canEdit(): boolean {
    const state = this.project().state;
    return state !== "running" && state !== "composing";
  }

  /** What is settled for the whole book, on one line; empty while nothing is. */
  readonly style = computed(() =>
    styleLabels(this.project().style, this.project().targetLanguage).join(" · "));

  /**
   * The cards the column shows before anything is spent on the book: why the
   * last run stopped, what the translation will not keep, what would help it.
   *
   * A handful at most, each built from a fact the project already holds — a card
   * that asked the main process a question would be a second screen inside
   * this one.
   */
  readonly alerts = computed<AlertCard[]>(() => {
    const found = this.project();
    const cards: AlertCard[] = [];

    // Two endings now, not one. `failed` means resuming would not fix it;
    // `paused` with a reason is a run waiting for something outside itself,
    // and calling it "Rifiutato" was telling the reader the wrong thing.
    if (found.state === "failed" || (found.state === "paused" && this.#stopped() !== null)) {
      cards.push({
        kind: "stopped",
        testid: "alert-stopped",
        tone: found.state === "failed" ? "danger" : "warning",
      });
    }
    // On a finished book too: one composed before the check existed says it is
    // done with whole pages still in the original.
    if (found.leftover > 0) cards.push({ kind: "leftover", testid: "alert-leftover", tone: "warning" });
    if (found.doubtful > 0) cards.push({ kind: "doubtful", testid: "alert-doubtful", tone: "warning" });
    if (sameLanguage(found.sourceLanguage, found.targetLanguage)) {
      cards.push({ kind: "language", testid: "alert-language", tone: "warning" });
    }
    if (found.layout !== "reflowable") cards.push({ kind: "layout", testid: "alert-layout", tone: "warning" });
    if (found.hasOverlays) cards.push({ kind: "overlays", testid: "alert-overlays", tone: "warning" });
    if (found.description === null) {
      cards.push({ kind: "description", testid: "alert-description", tone: "muted" });
    }
    return cards;
  });

  /** The classified reason of the last phase that carried one, whatever its outcome. */
  #stopped(): IpcFailure | null {
    for (const entry of [...this.project().phases].reverse()) {
      const code = entry.info?.["code"];
      if (typeof code !== "string") continue;
      const fault = entry.info?.["fault"];
      return { code, fault: (typeof fault === "string" ? fault : "defect") as IpcFailure["fault"] };
    }
    return null;
  }

  titleOf(card: AlertCard): string {
    if (card.kind !== "stopped") return ALERT_TITLES[card.kind];
    return this.project().state === "failed" ? "alerts.failed" : "alerts.paused";
  }

  bodyOf(card: AlertCard): string | null {
    if (card.kind === "leftover") {
      return this.#transloco.translate("alerts.leftoverBody", { count: this.project().leftover });
    }
    if (card.kind === "doubtful") {
      return this.#transloco.translate("alerts.doubtfulBody", { count: this.project().doubtful });
    }
    if (card.kind === "language") return this.#transloco.translate("project.sameLanguage");
    if (card.kind === "layout") return this.#transloco.translate("project.fixedLayout");
    if (card.kind === "overlays") return this.#transloco.translate("overlays.warning");
    if (card.kind === "description") return this.#transloco.translate("project.noDescription");
    const failure = this.#stopped();
    return failure === null ? null : tell(this.#transloco, failure).body;
  }

  /** What to do next, which is the whole point of classifying. */
  hintOf(card: AlertCard): string | null {
    if (card.kind === "leftover") return this.#transloco.translate("alerts.leftoverHint");
    if (card.kind === "doubtful") return this.#transloco.translate("alerts.doubtfulHint");
    if (card.kind !== "stopped") return null;
    const failure = this.#stopped();
    return failure === null ? null : tell(this.#transloco, failure).hint;
  }

  /** True where the fix is in Settings rather than in pressing Resume. */
  settingsHelp(card: AlertCard): boolean {
    if (card.kind === "language") return this.canEdit();
    if (card.kind !== "stopped") return false;
    const fault = this.#stopped()?.fault;
    return fault === "config" || fault === "exhausted";
  }

  /** The badge tone the state wears: the colour of what the state means. */
  tone(): Tone {
    return toneOf(this.project().state);
  }

  /**
   * The one act the column offers, and the event it sends. Read off the
   * machine's own answer, never re-derived from the state's name: a
   * condition written here a second time is a condition that can disagree
   * with the machine the day it changes.
   */
  primary(): { label: string; event: "START" | "PAUSE" } | null {
    if (this.can("PAUSE")) return { label: this.atTerms() ? "project.pause" : "library.pause", event: "PAUSE" };
    if (this.can("RESUME")) return { label: "library.resume", event: "START" };
    if (this.can("START")) return { label: "library.translate", event: "START" };
    return null;
  }

  /**
   * Whether the column can hand over a book.
   *
   * `COMPOSE` is deliberately not read here as an act to offer. `done` is not
   * final and the machine still accepts recomposing (see `project.machine.ts`),
   * but that is a step, and a reader wants the book the step produces. So the
   * column offers the book wherever there is one *or* one can still be
   * written, and `project.download` in the main process decides which of the
   * two it is looking at.
   */
  isDownloadable(): boolean {
    const found = this.project();
    return found.outputPath !== null || this.can("COMPOSE");
  }

  /**
   * True when the download shares the row with an act that outranks it.
   *
   * A run that stopped halfway can be picked up *and* handed over as far as it
   * got: resuming is the act worth top billing there, and the download goes
   * beside it, small — the same shape the compose button used to have.
   */
  showDownloadBeside(): boolean {
    return this.isDownloadable() && this.primary() !== null;
  }

  /** The testid the event's own button carries, so the gates and the live run keep clicking it by name. */
  testIdFor(event: "START" | "PAUSE"): string {
    return ACTION_TESTIDS[event];
  }

  onPrimary(event: "START" | "PAUSE"): void {
    if (event === "START") this.start.emit();
    else this.pause.emit();
  }

  /**
   * How long the last run has been going, or went. Null when none has ever
   * run. The words themselves come from `between`, which the phases share.
   */
  elapsed(): string | null {
    const started = this.project().runStartedAt;
    if (started === null) return null;
    return between(this.#transloco, started, this.project().runEndedAt ?? new Date().toISOString());
  }

  /** From which language into which: by name where there is somebody reading, by code elsewhere. */
  languages(): string {
    const { sourceLanguage, targetLanguage } = this.project();
    if (!this.atTerms()) return `${sourceLanguage ?? "—"} → ${targetLanguage}`;
    const names = new Intl.DisplayNames([this.#transloco.getActiveLang()], { type: "language" });
    const named = (code: string | null): string => {
      try {
        return code === null ? "—" : names.of(code) ?? code;
      } catch {
        // A book declares its own language, and may declare anything.
        return code ?? "—";
      }
    };
    return `${named(sourceLanguage)} → ${named(targetLanguage)}`;
  }

  /** A number with its thousands apart, four figures included: Italian leaves those together by default. */
  figure(value: number): string {
    return new Intl.NumberFormat(this.#transloco.getActiveLang(), { useGrouping: true }).format(value);
  }

  /** A timestamp as the reader's own calendar writes it, not as the database stored it. */
  date(iso: string): string {
    return new Intl.DateTimeFormat(this.#transloco.getActiveLang(), { dateStyle: "medium" }).format(new Date(iso));
  }

  /** A line's moment as the reader's own clock writes it: the log is a story of today before it is one of dates. */
  time(iso: string): string {
    return new Intl.DateTimeFormat(this.#transloco.getActiveLang(), { timeStyle: "medium" }).format(new Date(iso));
  }

  /**
   * The sentence a line says, in the reader's language. Event codes carry
   * their own catalogue entries; state codes are assembled from the phase's
   * name and how it ended. A code nobody catalogued shows as itself: a bare
   * word the reader can quote beats a blank line where a reason should be.
   */
  phrase(line: LogLine): string {
    if (line.kind === "event") {
      // The parameters were never passed, so a catalogue entry with
      // placeholders showed its `{{ }}` to the reader. The retry line is
      // nothing but its numbers.
      const info = { ...(line.info ?? {}) };
      // The sink writes milliseconds; the catalogue asks for seconds. The
      // conversion is a choice of language, not of data, so it lives here and
      // not in the log: the register keeps the milliseconds it measured.
      if (typeof info["waitMs"] === "number") info["seconds"] = Math.round(info["waitMs"] / 1000);
      if (typeof info["elapsedMs"] === "number") info["seconds"] = Math.round(info["elapsedMs"] / 1000);
      // A reason is a stable code, and a stable code is not Italian.
      // Interpolated as it arrives it put `PROVIDER_RATE_LIMITED` in the
      // middle of a sentence — the thing the catalogue exists to prevent,
      // reintroduced one layer further in. Untranslatable it stays as it is:
      // a word the reader can quote beats a gap where a reason should be.
      if (typeof info["reason"] === "string") {
        info["reason"] = this.#sentence(`codes.${info["reason"]}`, info["reason"]);
      }
      return this.#sentence(`codes.${line.code}`, line.code, info);
    }
    const [, subject, outcome = "left"] = line.code.split(".");
    if (line.code.startsWith("phase.")) {
      const seconds = line.info?.["durationSeconds"];
      return this.#transloco.translate(`project.log.phase.${outcome}`, {
        phase: this.#sentence(`phase.${subject}`, subject),
        duration: typeof seconds === "number" ? spell(this.#transloco, seconds) : "—",
      });
    }
    return this.#sentence(`state.${subject}`, subject);
  }

  /** The catalogue's sentence for a key, or the fallback when it has none. */
  #sentence(key: string, fallback: string, params: Record<string, unknown> = {}): string {
    const sentence = this.#transloco.translate(key, params);
    return sentence === key ? fallback : sentence;
  }

  async #loadLog(): Promise<void> {
    this.log.set(await this.#ipc.invoke("run.events", { projectId: this.project().id }));
  }

  async #loadRaw(): Promise<void> {
    const answer = await this.#ipc.invoke("run.diagnostics", { projectId: this.project().id });
    this.raw.set(answer.lines);
    this.rawPath.set(answer.path);
  }

  showRaw(): void {
    this.view.set("raw");
    void this.#loadRaw();
  }

  copyRaw(): void {
    void navigator.clipboard.writeText(this.rawLines().join("\n"));
  }

  revealRaw(): void {
    if (this.rawPath() !== "") void this.#ipc.invoke("file.reveal", { path: this.rawPath() });
  }

  /**
   * A reload now, and no more than one a second after it — the same breath
   * the units take, for the same reason: the first message is answered at
   * once, and whatever arrives during that second by one reload at its end.
   */
  #soon(): void {
    if (this.#beat !== null) {
      this.#pending = true;
      return;
    }
    void this.#loadLog();
    this.#beat = setTimeout(() => {
      this.#beat = null;
      if (!this.#pending) return;
      this.#pending = false;
      this.#soon();
    }, 1000);
  }
}
