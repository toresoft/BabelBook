import { TestBed } from "@angular/core/testing";
import { describe, expect, it, vi } from "vitest";
import it_IT from "../../../../../locales/it.json";
import type { ProjectDetail, Provider } from "../../../../../shared/dto.js";
import { IpcService } from "../../core/ipc.service";
import { provideI18n } from "../../core/i18n";
import { ProjectSettings } from "./project-settings";

const provider: Provider = {
  id: "pv1", name: "Acme", route: "acme", baseUrl: null, headers: {}, options: {},
  catalogId: null, catalogAt: null, hasKey: true,
  models: [
    { id: "m1", displayName: "M1", contextWindow: null, priceIn: null, priceOut: null,
      capabilities: { toolCall: true, reasoning: true, structuredOutput: true, attachment: false } },
    { id: "m2", displayName: "M2", contextWindow: null, priceIn: null, priceOut: null,
      capabilities: null },
  ],
};

const detail = (over: Partial<ProjectDetail> = {}): ProjectDetail => ({
  id: "p1", title: "A Book", coverPath: null, sourceLanguage: "en", targetLanguage: "it",
  state: "ready", progress: { done: 0, total: 10 }, layout: "reflowable",
  createdAt: "2026-08-31T00:00:00.000Z", outputPath: null,
  description: null, hasOverlays: false,
  providerId: "pv1", modelId: "m1", providerName: "Acme", modelName: "M1",
  autoAcceptTerms: true, autoAcceptExclusions: true, reasoningLevel: "off",
  actions: [], tokens: { in: 0, out: 0, reasoning: 0 }, cost: null,
  runStartedAt: null, runEndedAt: null, phases: [], finishedAt: null, leftover: 0, doubtful: 0, style: {},
  ...over,
});

function mount(project = detail(), answers: Record<string, unknown> = {}) {
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    if (channel in answers) {
      const answer = answers[channel];
      return typeof answer === "function" ? answer(payload) : answer;
    }
    if (channel === "providers.list") return [provider];
    if (channel === "ui.confirm") return { confirmed: true };
    return undefined;
  });
  TestBed.configureTestingModule({
    imports: [ProjectSettings],
    providers: [...provideI18n("it"), { provide: IpcService, useValue: { invoke, on: () => () => {} } }],
  });
  const fixture = TestBed.createComponent(ProjectSettings);
  fixture.componentRef.setInput("project", project);
  return { fixture, invoke };
}

const calls = (invoke: ReturnType<typeof vi.fn>, channel: string) =>
  invoke.mock.calls.filter(([name]: unknown[]) => name === channel);

describe("ProjectSettings", () => {
  it("saves the whole form in one call", async () => {
    const { fixture, invoke } = mount();
    await fixture.whenStable();

    fixture.componentInstance.autoAcceptTerms.set(false);
    fixture.componentInstance.description.set("A note");
    await fixture.componentInstance.save();

    expect(calls(invoke, "project.update")[0]![1]).toMatchObject({
      id: "p1", providerId: "pv1", modelId: "m1",
      autoAcceptTerms: false, autoAcceptExclusions: true, description: "A note",
    });
  });

  /** The picker is the model control now: the graft is alive, not just wired. */
  it("chooses the model through the picker", async () => {
    const { fixture } = mount();
    await fixture.whenStable();
    fixture.detectChanges();

    const picker = fixture.nativeElement.querySelector("[data-testid=edit-model]");
    const field = picker.querySelector("[data-testid=model-field]") as HTMLInputElement;
    expect(field).not.toBeNull();
    // The field is a view of the choice: it reads the model the project runs.
    expect(field.value).toBe("M1");
  });

  /**
   * The level is the book's own: it arrives with the project, stands in the
   * control, and leaves again inside the same `project.update` as the rest.
   */
  it("carries the book's reasoning level in and out", async () => {
    const { fixture, invoke } = mount(detail({ reasoningLevel: "high" }));
    await fixture.whenStable();
    fixture.detectChanges();

    const control = fixture.nativeElement
      .querySelector("[data-testid=edit-reasoning]") as HTMLSelectElement;
    expect(control.value).toBe("high");

    await fixture.componentInstance.save();
    expect(calls(invoke, "project.update")[0]![1]).toMatchObject({ reasoningLevel: "high" });
  });

  it("offers the control only for a model that declares it can reason", async () => {
    const { fixture } = mount(detail({ reasoningLevel: "high" }));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector("[data-testid=edit-reasoning]")).not.toBeNull();

    fixture.componentInstance.pickModel("m2");   // declares nothing
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector("[data-testid=edit-reasoning]")).toBeNull();
  });

  /** The level is part of the cache key, exactly like the model and the languages. */
  describe("the style of the book", () => {
    const control = (fixture: ReturnType<typeof mount>["fixture"], name: string) =>
      fixture.nativeElement.querySelector(`[data-testid=edit-style-${name}]`) as HTMLSelectElement | null;
    const pick = (element: HTMLSelectElement | HTMLInputElement, value: string, event: string): void => {
      element.value = value;
      element.dispatchEvent(new Event(event));
    };
    const saved = (invoke: ReturnType<typeof vi.fn>) =>
      (calls(invoke, "project.update")[0]![1] as { style?: unknown }).style;

    it("shows what was settled, and hands it back untouched", async () => {
      const style = { past: "remoto", reader: "", tone: "asciutto" };
      const { fixture, invoke } = mount(detail({ style }));
      await fixture.whenStable();
      fixture.detectChanges();
      await fixture.whenStable();

      expect(control(fixture, "past")!.selectedOptions[0]!.textContent).toContain("passato remoto");
      expect(control(fixture, "reader")!.selectedOptions[0]!.textContent!.trim()).toBe(it_IT.project.style.none);
      expect(control(fixture, "tone")!.value).toBe("asciutto");
      await fixture.componentInstance.save();
      expect(saved(invoke)).toEqual(style);
    });

    it("leaves to the model what nobody chose, and says so", async () => {
      const { fixture, invoke } = mount();
      await fixture.whenStable();
      fixture.detectChanges();
      await fixture.whenStable();
      expect(control(fixture, "past")!.selectedOptions[0]!.textContent!.trim()).toBe(it_IT.project.style.auto);

      pick(control(fixture, "reader")!, "voi", "change");
      await fixture.componentInstance.save();
      expect(saved(invoke)).toEqual({ reader: "voi" });
    });

    /** Nobody asks the model any more: promising it would be a lie. */
    it("does not promise the model will decide once the book is begun", async () => {
      const { fixture } = mount(detail({ progress: { done: 3, total: 10 } }));
      await fixture.whenStable();
      fixture.detectChanges();
      await fixture.whenStable();
      expect(control(fixture, "past")!.selectedOptions[0]!.textContent!.trim()).toBe(it_IT.project.style.open);
    });

    it("offers what the chosen language has, and drops a choice it does not", async () => {
      const { fixture, invoke } = mount(detail({ style: { past: "remoto", tone: "secco" } }));
      await fixture.whenStable();
      fixture.componentInstance.targetLanguage.set("es");
      fixture.detectChanges();
      await fixture.whenStable();

      expect(control(fixture, "past")).toBeNull();
      expect(control(fixture, "reader")!.textContent).toContain("usted");
      await fixture.componentInstance.save();
      expect(saved(invoke)).toEqual({ tone: "secco" });
    });
  });

  it("asks before a reasoning change that stops the work already paid for from counting", async () => {
    const { fixture, invoke } = mount(detail({ progress: { done: 7, total: 10 } }));
    await fixture.whenStable();

    fixture.componentInstance.reasoningLevel.set("high");
    await fixture.componentInstance.save();

    expect(calls(invoke, "ui.confirm")[0]![1])
      .toMatchObject({ kind: "contractChange", detail: { title: "A Book", done: 7 } });
    expect(calls(invoke, "project.update")).toHaveLength(1);
  });

  it("asks before a change that stops the work already paid for from counting", async () => {
    const { fixture, invoke } = mount(detail({ progress: { done: 7, total: 10 } }));
    await fixture.whenStable();

    fixture.componentInstance.pickModel("m2");
    await fixture.componentInstance.save();

    expect(calls(invoke, "ui.confirm")[0]![1])
      .toMatchObject({ kind: "contractChange", detail: { title: "A Book", done: 7 } });
  });

  it("does not ask when there is nothing to lose", async () => {
    const { fixture, invoke } = mount(detail({ progress: { done: 0, total: 10 } }));
    await fixture.whenStable();

    fixture.componentInstance.pickModel("m2");
    await fixture.componentInstance.save();

    // A question with no stake teaches people to click through questions
    // that have one.
    expect(calls(invoke, "ui.confirm")).toHaveLength(0);
    expect(calls(invoke, "project.update")).toHaveLength(1);
  });

  it("says when the two languages are the same, where they can be put right", async () => {
    const { fixture } = mount(detail({ sourceLanguage: "it" }));
    await fixture.whenStable();
    fixture.detectChanges();
    const warning = (): HTMLElement | null =>
      fixture.nativeElement.querySelector("[data-testid=edit-same-language]");
    expect(warning()).not.toBeNull();

    fixture.componentInstance.sourceLanguage.set("en");
    fixture.detectChanges();
    expect(warning()).toBeNull();
  });

  it("does not ask when only the endpoint changes", async () => {
    const other: Provider = { ...provider, id: "pv2", name: "Other" };
    const { fixture, invoke } = mount(
      detail({ progress: { done: 7, total: 10 } }),
      { "providers.list": [provider, other] },
    );
    await fixture.whenStable();

    // The cache key is made of the model, not of who serves it: the same model
    // reached through another endpoint is the same work.
    fixture.componentInstance.pickProvider("pv2");
    fixture.componentInstance.pickModel("m1");
    await fixture.componentInstance.save();

    expect(calls(invoke, "ui.confirm")).toHaveLength(0);
  });

  it("keeps the row as it was when the question is answered no", async () => {
    const { fixture, invoke } = mount(
      detail({ progress: { done: 7, total: 10 } }),
      { "ui.confirm": { confirmed: false } },
    );
    await fixture.whenStable();

    fixture.componentInstance.pickModel("m2");
    await fixture.componentInstance.save();

    expect(calls(invoke, "project.update")).toHaveLength(0);
  });
});
