import {
  ChangeDetectionStrategy, Component, computed, effect, inject, input, OnDestroy, signal,
} from "@angular/core";
import { FormsModule } from "@angular/forms";
import { RouterLink } from "@angular/router";
import { TranslocoDirective, TranslocoService } from "@jsverse/transloco";
import { isBucket } from "../../../../shared/buckets.js";
import type { ProjectSummary, Provider } from "../../../../shared/dto.js";
import { IpcService } from "../core/ipc.service";
import { tell, type Told } from "../core/failure";
import { mayStart } from "../core/start";
import { tone as toneOf, type Tone } from "../core/tones";

@Component({
  selector: "bb-library",
  standalone: true,
  imports: [FormsModule, RouterLink, TranslocoDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./library.html",
  styleUrl: "./library.css",
})
export class Library implements OnDestroy {
  readonly projects = signal<ProjectSummary[]>([]);
  readonly filter = signal("");
  readonly loading = signal(true);
  readonly bucket = input<string>("all");

  readonly providers = signal<Provider[]>([]);

  /** The last start that was refused, and whose: a shelf holds many books. */
  readonly startFailure = signal<{ title: string; told: Told } | null>(null);

  /**
   * Whether anything here could translate a book.
   *
   * A provider with no models does not count: the new-project form asks for a
   * model as well, so an enabled button would open a form nobody can finish.
   */
  readonly canCreate = computed(() =>
    this.providers().some((provider) => provider.models.length > 0));

  #ipc = inject(IpcService);
  #transloco = inject(TranslocoService);
  #unsubscribe: Array<() => void> = [];

  constructor() {
    // A route change is a new question for the database, not a new component.
    // The effect is also the first load's driver: the component is created
    // with a bucket already, so an eager reload here would ask twice.
    effect(() => {
      this.bucket();
      void this.reload();
    });
    // The main process is the one that knows a project changed — a translation
    // finished, a project was deleted from another window. Polling would show
    // a stale library between ticks.
    this.#unsubscribe.push(this.#ipc.on("project.changed", () => void this.reload()));
    void this.#loadProviders();
    // A provider connected in the settings must light this button back up
    // without a restart.
    this.#unsubscribe.push(this.#ipc.on("providers.changed", () => void this.#loadProviders()));
    this.#unsubscribe.push(this.#ipc.on("run.progress", (progress) => {
      this.projects.update((projects) => projects.map((project) =>
        project.id === progress.projectId
          ? { ...project, progress: { done: progress.done, total: progress.total } }
          : project));
    }));
  }

  ngOnDestroy(): void {
    for (const off of this.#unsubscribe) off();
  }

  async reload(): Promise<void> {
    this.loading.set(true);
    const routeBucket = this.bucket();
    const bucket = isBucket(routeBucket) ? routeBucket : "all";
    this.projects.set(await this.#ipc.invoke("projects.list", { filter: this.filter(), bucket }));
    this.loading.set(false);
  }

  onFilter(value: string): void {
    this.filter.set(value);
    void this.reload();
  }

  async #loadProviders(): Promise<void> {
    this.providers.set(await this.#ipc.invoke("providers.list", undefined));
  }

  percent(project: ProjectSummary): number {
    return project.progress.total === 0
      ? 0
      : Math.round((project.progress.done / project.progress.total) * 100);
  }

  /**
   * A count as the reader's language writes it.
   *
   * `5647` and `5.647` are the same number and not the same glance: a shelf is
   * read at a glance, and the separator is what spares the reader from
   * counting the figures.
   */
  count(n: number): string {
    return new Intl.NumberFormat(this.#transloco.getActiveLang()).format(n);
  }

  /**
   * The book, opened with whatever the desktop uses.
   *
   * Asked for by project, not by path: whether a composition has to run first
   * is the main process's answer to give, and a tile re-deriving it from a
   * state's name would be free to disagree with the book's own screen.
   */
  open(project: ProjectSummary): void {
    void this.#ipc.invoke("project.download", { projectId: project.id }).catch(() => {});
  }

  /** The badge tone the state wears: the colour of what the state means. */
  tone(state: string): Tone {
    return toneOf(state);
  }

  /** Start and resume are the same command: the machine decides which is lawful. */
  async onStart(project: ProjectSummary): Promise<void> {
    this.startFailure.set(null);
    if (!(await mayStart(this.#ipc, project, this.#transloco.getActiveLang()))) return;
    try {
      await this.#ipc.invoke("run.start", { projectId: project.id });
    } catch (error) {
      // A refusal leaves the tile in the state it shows, which without a word
      // is indistinguishable from a button that does nothing.
      this.startFailure.set({ title: project.title, told: tell(this.#transloco, error) });
    }
  }

  onPause(project: ProjectSummary): void {
    void this.#ipc.invoke("run.pause", { projectId: project.id }).catch(() => {});
  }

  /**
   * Deleting asks first, and the question names the book.
   *
   * The main process assembles the sentence and the platform draws the box;
   * the window only says which act it is about to perform.
   */
  async remove(project: ProjectSummary): Promise<void> {
    const { confirmed } = await this.#ipc.invoke("ui.confirm", {
      kind: "deleteProject", detail: { title: project.title },
    });
    if (!confirmed) return;

    await this.#ipc.invoke("project.delete", { id: project.id });
    await this.reload();
  }
}
