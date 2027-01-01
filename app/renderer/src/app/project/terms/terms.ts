import {
  ChangeDetectionStrategy, Component, computed, effect, ElementRef, inject, input, OnDestroy, output, signal,
  viewChild,
} from "@angular/core";
import { TranslocoDirective } from "@jsverse/transloco";
import type { GlossaryView, TermRow, TermRule } from "../../../../../shared/dto.js";
import { IpcService } from "../../core/ipc.service";
import { Detail } from "../detail";

type Approval = TermRow["approval"];

/** What the user has changed about a term and the main process has not stored yet. */
interface Edit {
  target?: string | null;
  rule?: TermRule;
  approval?: Approval;
}

/** What the list can be narrowed to, in the order it is offered. */
const FILTERS = ["all", "left", "made"] as const;
type Filter = (typeof FILTERS)[number];

const RULES = ["must", "prefer", "dnt"] as const;

/**
 * The terms gate.
 *
 * Three rules shape it. A decision is stored as it is made: held back until a
 * second button, the same verdict was kept or lost depending on how it had
 * been given. Decisions taken together go in one call, because approving forty
 * terms is one decision about a screenful and forty transactions would leave
 * the gate half-answered if one failed in the middle. And a change that would
 * throw away existing translations waits, and shows what it costs first: the
 * prototype discarded the whole session at every change of configuration, and
 * the price of that arrived on the invoice.
 */
@Component({
  selector: "bb-terms",
  standalone: true,
  imports: [Detail, TranslocoDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./terms.html",
  styleUrls: ["../list.css", "./terms.css"],
})
export class Terms implements OnDestroy {
  readonly projectId = input.required<string>();
  /**
   * Whether the machine is waiting for this gate. The tab is there for the
   * whole life of the book, and "save and go on" has somewhere to go only here.
   */
  readonly gate = input(false);
  /** What stopped the run from going on; null as it is asked again. */
  readonly refused = output<unknown>();
  /** How many terms have no verdict, for the tab that carries the count. */
  readonly left = output<number>();
  readonly filters = FILTERS;
  readonly rules = RULES;

  readonly terms = signal<TermRow[]>([]);
  readonly glossaries = signal<GlossaryView[]>([]);
  readonly edits = signal<Record<string, Edit>>({});
  readonly failure = signal<string | null>(null);

  /** What a staged change would undo, asked before it is applied. */
  readonly invalidation = signal<
    { units: string[]; cost: { tokensIn: number; tokensOut: number } | null } | null
  >(null);

  /** True from the press that goes on to the machine's answer, or a second press would go twice. */
  readonly going = signal(false);
  /** Whether the question about the terms without a verdict is on screen. */
  readonly asking = signal(false);
  /** The terms the last press approved together, for as long as it can be taken back. */
  readonly together = signal<string[]>([]);

  /** Every term as the screen shows it: what is stored, and what was changed on top. */
  readonly seen = computed(() => {
    const edits = this.edits();
    return this.terms().map((term) => (term.id in edits ? { ...term, ...edits[term.id] } : term));
  });
  readonly pending = computed(() => this.seen().filter((term) => term.approval === "pending"));
  readonly pendingNames = computed(() => this.pending().map((term) => term.source).join(", "));
  readonly counts = computed<Record<Filter, number>>(() => {
    const all = this.seen().length;
    const left = this.pending().length;
    return { all, left, made: all - left };
  });

  readonly filter = signal<Filter>("all");
  readonly query = signal("");
  /** The term being read in full, if any: one at a time, like a form. */
  readonly open = signal<string | null>(null);
  readonly opened = computed(() =>
    this.seen().find((term) => term.id === this.open()) ?? null);

  /**
   * The rows the filter and the search leave, judged on what the row shows,
   * so a term leaves the "to decide" list the moment it is decided.
   */
  readonly rows = computed(() => {
    const filter = this.filter();
    const query = this.query().trim().toLowerCase();
    return this.seen().filter((term) => {
      if (filter !== "all" && (filter === "left") !== (term.approval === "pending")) return false;
      return query === ""
        || `${term.source} ${term.target ?? ""} ${term.context ?? ""}`.toLowerCase().includes(query);
    });
  });

  #ipc = inject(IpcService);
  #off: Array<() => void> = [];
  /** Settles when every decision already on its way has been answered. */
  #sending: Promise<unknown> = Promise.resolve();
  private readonly question = viewChild<ElementRef<HTMLDialogElement>>("question");

  constructor() {
    // The input arrives after construction, so the load is an effect on it
    // rather than something the constructor does once with an empty id.
    effect(() => {
      const id = this.projectId();
      if (id !== "") void this.reload(id);
    });
    effect(() => this.left.emit(this.pending().length));
    // As a modal and not with the attribute: the browser then keeps the focus
    // inside the question and hands it back to the button that asked it.
    effect(() => {
      const question = this.question()?.nativeElement;
      if (question !== undefined && !question.open) question.showModal();
    });

    // The candidates arrive when the extraction ends, and the gate may already be
    // on screen: without this it stays empty over a book that has terms.
    this.#off.push(this.#ipc.on("project.changed", (changed) => {
      if (changed.id === this.projectId()) void this.reload();
    }));
  }

  ngOnDestroy(): void {
    for (const off of this.#off) off();
  }

  async reload(projectId = this.projectId()): Promise<void> {
    const [terms, glossaries] = await Promise.all([
      this.#ipc.invoke("terms.list", { projectId }),
      this.#ipc.invoke("glossaries.list", undefined),
    ]);
    this.terms.set(terms);
    this.glossaries.set(glossaries);
  }

  /**
   * The verdict a button gives, or takes back when the term has it already.
   *
   * Except that approving what is approved already, once the book has been
   * through the gate, is how somebody insists on a term it did not follow: it
   * asks what an edit asks. Taken in silence, it looked like an order and
   * redid nothing. At the gate there is nothing to redo yet.
   */
  async decide(id: string, approval: "approved" | "rejected"): Promise<void> {
    const given = this.seen().find((term) => term.id === id)?.approval === approval;
    const insists = approval === "approved" && !this.gate();
    await this.#change(id, { approval: given && !insists ? "pending" : approval });
  }

  /** Changes a rendering, and asks what that would undo. */
  async edit(id: string, patch: { target?: string | null; rule?: TermRule }): Promise<void> {
    await this.#change(id, patch);
  }

  async #change(id: string, patch: Edit): Promise<void> {
    this.together.set([]);
    this.edits.update((all) => ({ ...all, [id]: { ...all[id], ...patch } }));
    const waiting = this.#undoing();
    if (!waiting.includes(id)) {
      await this.#send([id]);
      // The warning counted this one too, if it was up.
      if (this.invalidation() !== null) await this.#preview(waiting);
      return;
    }
    if (!(await this.#preview(waiting))) await this.#send(waiting);
  }

  /**
   * The changes that could undo translations: to a term that was approved, and
   * still is, in a book past the gate. Anything else cannot, because nothing
   * was translated under it, and asking would be a question with a known answer.
   */
  #undoing(): string[] {
    if (this.gate()) return [];
    const edits = this.edits();
    return this.terms()
      .filter((term) => term.approval === "approved" && term.id in edits
        && (edits[term.id]!.approval ?? "approved") === "approved")
      .map((term) => term.id);
  }

  /**
   * What applying these would redo, and whether it is anything.
   *
   * About every change that waits, because one press applies them all: asking
   * about the last alone announced its units and left the others' translations
   * carrying the old word.
   */
  async #preview(termIds: string[]): Promise<boolean> {
    if (termIds.length === 0) {
      this.invalidation.set(null);
      return false;
    }
    const preview = await this.#ipc.invoke("terms.previewInvalidation", {
      projectId: this.projectId(), termIds,
    });
    this.invalidation.set(preview.units.length === 0 ? null : preview);
    return preview.units.length > 0;
  }

  /** Applies what the warning announced, and redoes it. */
  async confirm(): Promise<void> {
    await this.#send(this.#undoing(), this.invalidation()?.units);
  }

  /** Calls the change off: what was written goes, and the row says again what is stored. */
  dismiss(): void {
    const waiting = new Set(this.#undoing());
    this.invalidation.set(null);
    this.edits.update((all) => Object.fromEntries(Object.entries(all).filter(([id]) => !waiting.has(id))));
  }

  /** Approves everything still without a verdict, in one call. */
  async approveAll(): Promise<void> {
    const ids = this.pending().map((term) => term.id);
    if (await this.#together(ids, "approved")) this.together.set(ids);
  }

  async undo(): Promise<void> {
    const ids = this.together();
    this.together.set([]);
    await this.#together(ids, "pending");
  }

  async #together(ids: string[], approval: Approval): Promise<boolean> {
    this.edits.update((all) => ({
      ...all, ...Object.fromEntries(ids.map((id) => [id, { ...all[id], approval }])),
    }));
    return this.#send(ids);
  }

  /** Sends again what was refused. What waits for its own confirmation is not that. */
  async retry(): Promise<boolean> {
    const waiting = this.invalidation() === null ? [] : this.#undoing();
    return this.#send(Object.keys(this.edits()).filter((id) => !waiting.includes(id)));
  }

  /**
   * Stores the changes to these terms, and says whether it could.
   *
   * `retranslate` is what the warning announced, and only a press under that
   * warning sends it.
   */
  #send(ids: string[], retranslate?: string[]): Promise<boolean> {
    const sent = this.#store(ids, retranslate);
    this.#sending = Promise.all([this.#sending, sent]);
    return sent;
  }

  async #store(ids: string[], retranslate?: string[]): Promise<boolean> {
    const edits = this.edits();
    const approvals = new Map(this.seen().map((term) => [term.id, term.approval]));
    const decisions = ids.filter((id) => id in edits && approvals.has(id)).map((id) => ({
      id,
      approval: approvals.get(id)!,
      ...(edits[id]!.target === undefined ? {} : { target: edits[id]!.target }),
      ...(edits[id]!.rule === undefined ? {} : { rule: edits[id]!.rule }),
    }));
    if (decisions.length === 0) return true;

    try {
      // One call. Forty separate transactions leave the gate half-answered
      // when one of them fails, and nothing downstream can tell that apart
      // from a user who approved exactly those and no others.
      await this.#ipc.invoke("terms.decide", {
        projectId: this.projectId(), decisions,
        ...(retranslate === undefined ? {} : { retranslate }),
      });
    } catch (error) {
      this.failure.set((error as { code?: string }).code ?? "unknown");
      // With units to redo, saving is also starting, and what stopped it has a
      // name: another book on the engine, a key that cannot be read.
      if (retranslate !== undefined) this.refused.emit(error);
      return false;
    }

    this.failure.set(null);
    if (retranslate !== undefined) {
      this.invalidation.set(null);
      this.refused.emit(null);
    }
    // Written into the list instead of asking for it again: counting every term
    // in every paragraph is not work to repeat at each press, and a list that
    // comes back sorted moves the next row from under the pointer.
    const stored = new Map(decisions.map((decision) => [decision.id, decision]));
    this.terms.update((all) => all.map((term) =>
      stored.has(term.id) ? { ...term, ...stored.get(term.id) } : term));
    // Only what was sent, as it was sent: a second press on the same term may
    // have been made while the first was on its way.
    this.edits.update((all) => Object.fromEntries(
      Object.entries(all).filter(([id, edit]) => !stored.has(id) || edit !== edits[id])));
    return true;
  }

  /**
   * On to the next phase, if there is nothing to say first.
   *
   * A term without a verdict is dropped by everything that follows, so a press
   * made without noticing them is a question answered by accident.
   */
  async proceed(): Promise<void> {
    await this.#sending;
    if (this.failure() !== null && !(await this.retry())) return;
    if (this.pending().length > 0) this.asking.set(true);
    else await this.#go();
  }

  async approveAndGo(): Promise<void> {
    this.back();
    if (await this.#together(this.pending().map((term) => term.id), "approved")) await this.#go();
  }

  async goAnyway(): Promise<void> {
    this.back();
    await this.#go();
  }

  back(): void {
    this.question()?.nativeElement.close();
    this.asking.set(false);
  }

  /** Unblocks the machine, once everything decided is stored. */
  async #go(): Promise<void> {
    if (this.going()) return;
    this.going.set(true);
    this.refused.emit(null);
    try {
      await this.#ipc.invoke("run.approve", { projectId: this.projectId(), gate: "terms" });
    } catch (error) {
      this.refused.emit(error);
    } finally {
      this.going.set(false);
    }
  }

  showAll(): void {
    this.filter.set("all");
    this.query.set("");
  }

  async promote(id: string, glossaryId: string): Promise<void> {
    if (glossaryId === "") return;
    this.failure.set(null);
    try {
      await this.#ipc.invoke("terms.promote", { termId: id, glossaryId });
    } catch (error) {
      this.failure.set((error as { code?: string }).code ?? "unknown");
    }
  }
}
