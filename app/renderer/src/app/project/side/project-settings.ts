import {
  ChangeDetectionStrategy, Component, computed, inject, input, OnInit, output, signal,
} from "@angular/core";
import { FormsModule } from "@angular/forms";
import { TranslocoDirective } from "@jsverse/transloco";
import {
  REASONING_LEVELS,
  type ProjectDetail,
  type Provider,
  type ReasoningLevel,
} from "../../../../../shared/dto.js";
import { sameLanguage } from "../../../../../shared/languages.js";
import { styleChoices, TONE_MAX, type BookStyle } from "../../../../../shared/style.js";
import { IpcService } from "../../core/ipc.service";
import { TARGET_LANGUAGES } from "../../core/languages";
import { ModelPicker } from "../../core/model-picker";
import { Detail } from "../detail";

/** The value of a choice nobody made; the empty one is a choice, of saying nothing. */
const OPEN = "open";

/**
 * A project, after it was created.
 *
 * Until this existed a book's provider could only be chosen on the way in, and
 * a provider chosen once was a provider forever. The dialog is the same modal
 * shell the column already uses for the description: one guest at a time in
 * front of the work, not a second screen.
 *
 * It asks the main process for exactly one thing — the provider list — because
 * the project itself arrives already loaded from the column above it.
 */
@Component({
  selector: "bb-project-settings",
  standalone: true,
  imports: [Detail, FormsModule, ModelPicker, TranslocoDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./project-settings.html",
  styleUrl: "./project-settings.css",
})
export class ProjectSettings {
  readonly project = input.required<ProjectDetail>();
  readonly closed = output<void>();

  readonly languages = TARGET_LANGUAGES;

  readonly providers = signal<Provider[]>([]);
  readonly providerId = signal<string | null>(null);
  readonly modelId = signal<string | null>(null);
  readonly targetLanguage = signal("it");
  readonly sourceLanguage = signal("");
  readonly description = signal("");
  readonly autoAcceptTerms = signal(true);
  readonly autoAcceptExclusions = signal(true);
  readonly saving = signal(false);

  readonly usable = computed(() =>
    this.providers().filter((provider) => provider.models.length > 0));

  readonly chosenProvider = computed(() =>
    this.providers().find((provider) => provider.id === this.providerId()) ?? null);

  readonly reasoningLevel = signal<ReasoningLevel>("off");
  readonly reasoningLevels = REASONING_LEVELS;

  /**
   * The chosen model, when it says it can think.
   *
   * A model that declares nothing is not a yes: an unknown is not permission,
   * and a control offered over one would send a word nowhere.
   */
  readonly canReason = computed(() => {
    const model = this.chosenProvider()?.models.find((m) => m.id === this.modelId()) ?? null;
    return model?.capabilities?.reasoning === true;
  });

  /** What the language being chosen leaves open, so the offer follows the select above it. */
  readonly choices = computed(() => styleChoices(this.targetLanguage()));
  readonly past = signal<string>(OPEN);
  readonly reader = signal<string>(OPEN);
  readonly tone = signal("");
  readonly toneMax = TONE_MAX;
  readonly open = OPEN;

  /**
   * What an open choice comes to. The model is asked once, before the first
   * page: in a book already begun nobody asks it, and nobody will.
   */
  readonly openLabel = computed(() =>
    this.project().progress.done > 0 ? "project.style.open" : "project.style.auto");

  /** The choice as this language can hold it: one it does not have is open again. */
  readonly pastChosen = computed(() => this.#held(this.past(), "past"));
  readonly readerChosen = computed(() => this.#held(this.reader(), "reader"));

  /** The same warning the creation form gives, where the mistake can be undone. */
  readonly sameLanguage = computed(() => sameLanguage(this.sourceLanguage(), this.targetLanguage()));

  readonly canSave = computed(() => this.providerId() !== null && this.modelId() !== null);

  /**
   * Whether this form changes what the stored translations were made under.
   *
   * `projectCacheKey` digests the model, the reasoning level and both
   * languages; the provider is not in it, because the key names the model and
   * not who served it. Change any of the four and the work already paid for
   * stays on the disk and stops counting — which is the question the
   * confirmation asks.
   */
  readonly contractChanged = computed(() => {
    const found = this.project();
    const source = this.sourceLanguage() === "" ? null : this.sourceLanguage();
    return this.modelId() !== found.modelId
      || this.reasoningLevel() !== found.reasoningLevel
      || this.targetLanguage() !== found.targetLanguage
      || source !== found.sourceLanguage;
  });

  #ipc = inject(IpcService);

  // Not the constructor: a required input is not there yet while it runs, and
  // the form is built out of the project's own values.
  ngOnInit(): void {
    void this.#load();
  }

  async #load(): Promise<void> {
    const found = this.project();
    this.providers.set(await this.#ipc.invoke("providers.list", undefined));
    this.providerId.set(found.providerId);
    this.modelId.set(found.modelId);
    this.targetLanguage.set(found.targetLanguage);
    this.sourceLanguage.set(found.sourceLanguage ?? "");
    this.description.set(found.description ?? "");
    this.autoAcceptTerms.set(found.autoAcceptTerms);
    this.autoAcceptExclusions.set(found.autoAcceptExclusions);
    this.reasoningLevel.set(found.reasoningLevel);
    this.past.set(found.style.past ?? OPEN);
    this.reader.set(found.style.reader ?? OPEN);
    this.tone.set(found.style.tone ?? "");
  }

  #held(value: string, field: "past" | "reader"): string {
    return value === "" || this.choices()[field].some((choice) => choice.value === value) ? value : OPEN;
  }

  /** All of it, because a key left out is handed back to the model. */
  #style(): BookStyle {
    const style: BookStyle = {};
    if (this.choices().past.length > 0 && this.pastChosen() !== OPEN) style.past = this.pastChosen();
    if (this.choices().reader.length > 0 && this.readerChosen() !== OPEN) style.reader = this.readerChosen();
    // An empty field says nothing, unless that is what was settled already.
    const tone = this.tone().trim();
    if (tone !== "" || this.project().style.tone === "") style.tone = tone;
    return style;
  }

  /** Choosing a provider takes its first model along, as the form's best guess. */
  pickProvider(id: string): void {
    this.providerId.set(id);
    this.modelId.set(this.providers().find((provider) => provider.id === id)?.models[0]?.id ?? null);
  }

  pickModel(id: string): void {
    this.modelId.set(id);
  }

  async save(): Promise<void> {
    const found = this.project();
    const providerId = this.providerId();
    const modelId = this.modelId();
    if (providerId === null || modelId === null) return;

    // Only when there is something to lose. A question with no stake teaches
    // people to click through the questions that have one.
    if (this.contractChanged() && found.progress.done > 0) {
      const { confirmed } = await this.#ipc.invoke("ui.confirm", {
        kind: "contractChange",
        detail: { title: found.title, done: found.progress.done },
      });
      if (!confirmed) return;
    }

    this.saving.set(true);
    try {
      await this.#ipc.invoke("project.update", {
        id: found.id,
        providerId,
        modelId,
        reasoningLevel: this.reasoningLevel(),
        targetLanguage: this.targetLanguage(),
        sourceLanguage: this.sourceLanguage() === "" ? null : this.sourceLanguage(),
        description: this.description(),
        style: this.#style(),
        autoAcceptTerms: this.autoAcceptTerms(),
        autoAcceptExclusions: this.autoAcceptExclusions(),
      });
    } finally {
      this.saving.set(false);
    }
    // The reload arrives on its own: the main process broadcasts
    // `project.changed`, and the screen above is already listening.
    this.closed.emit();
  }
}
