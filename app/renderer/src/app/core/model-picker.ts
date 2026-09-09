import {
  ChangeDetectionStrategy, Component, computed, input, output, signal,
} from "@angular/core";
import { TranslocoDirective } from "@jsverse/transloco";
import type { ProviderModel } from "../../../../shared/dto.js";

/**
 * A model, chosen out of however many the endpoint serves.
 *
 * It replaces a `<select>` that worked only because the catalogue's providers
 * offer ten models each. OpenRouter offers hundreds, in the order its `/models`
 * happened to list them, and scrolling that is not choosing — it is giving up.
 *
 * The filtering is here and not in the main process because `providers.list`
 * has already handed the renderer every model: a round trip would fetch what
 * is in hand, and add a latency to something that answers on each keystroke.
 * Typing opens the list too, so a query can never sit in the field while the
 * choices stay hidden.
 *
 * The order is this component's too. `modelsOf` returns them in the order the
 * endpoint declared, which is a fact about the endpoint worth keeping; sorting
 * is a question of presentation, and belongs where the presenting happens.
 */
@Component({
  selector: "bb-model-picker",
  standalone: true,
  imports: [TranslocoDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./model-picker.html",
  styleUrl: "./model-picker.css",
})
export class ModelPicker {
  readonly models = input.required<ProviderModel[]>();
  readonly modelId = input<string | null>(null);
  readonly chosen = output<string>();

  readonly opened = signal(false);
  readonly query = signal("");
  readonly active = signal(0);

  private readonly byName = computed(() =>
    [...this.models()].sort((a, b) =>
      (a.displayName || a.id).localeCompare(b.displayName || b.id)));

  /**
   * Every word of the query has to appear somewhere, in the name or in the id.
   * The AND is what lets "sonnet claude" and "claude sonnet" find the same
   * rows: nobody should have to guess the order they were written in.
   */
  readonly shown = computed(() => {
    const words = this.query().toLowerCase().split(/\s+/).filter((word) => word !== "");
    if (words.length === 0) return this.byName();
    return this.byName().filter((model) => {
      const haystack = `${model.displayName} ${model.id}`.toLowerCase();
      return words.every((word) => haystack.includes(word));
    });
  });

  /** What the closed field reads: the choice, by the name it is known by. */
  readonly label = computed(() => {
    const found = this.models().find((model) => model.id === this.modelId());
    return found === undefined ? "" : (found.displayName || found.id);
  });

  /** What the field shows: the query while choosing, the choice while not. */
  readonly text = computed(() => this.opened() ? this.query() : this.label());

  open(): void {
    this.opened.set(true);
    this.query.set("");
    this.active.set(0);
  }

  /**
   * Typing narrows, and opens: a query is a request to choose, never free
   * text. The signal is set directly rather than through `open()`, which
   * would clear the query the keystroke just wrote.
   */
  filter(text: string): void {
    this.opened.set(true);
    this.query.set(text);
    // The highlight cannot outlive the list it pointed into.
    this.active.set(0);
  }

  move(by: number): void {
    // An arrow on a closed list is a request to see it, not to walk it.
    if (!this.opened()) {
      this.open();
      return;
    }
    const last = this.shown().length - 1;
    if (last < 0) return;
    this.active.set(Math.min(Math.max(this.active() + by, 0), last));
  }

  /** Choosing closes it; the parent decides what the choice means. */
  take(): void {
    // Enter while closed chooses nothing: nothing is on screen to have chosen.
    if (!this.opened()) return;
    const model = this.shown()[this.active()];
    if (model === undefined) return;
    this.opened.set(false);
    this.query.set("");
    this.chosen.emit(model.id);
  }

  pick(id: string): void {
    this.opened.set(false);
    this.query.set("");
    this.chosen.emit(id);
  }

  /**
   * Escape and blur put the choice back and choose nothing.
   *
   * The box is a view of what is stored, never a half-typed value somebody
   * could leave behind: a field reading "claude sonn" over a project running
   * another model is a screen saying something untrue.
   */
  dismiss(): void {
    this.opened.set(false);
    this.query.set("");
  }
}
