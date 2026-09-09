import { TestBed } from "@angular/core/testing";
import { describe, expect, it } from "vitest";
import type { ProviderModel } from "../../../../shared/dto.js";
import { provideI18n } from "./i18n";
import { ModelPicker } from "./model-picker";

const model = (id: string, displayName: string): ProviderModel => ({
  id, displayName, contextWindow: null, priceIn: null, priceOut: null, capabilities: null,
});

// Deliberately out of order, and deliberately not alphabetical by id either.
const models: ProviderModel[] = [
  model("anthropic/claude-3.7-sonnet", "Claude 3.7 Sonnet"),
  model("openai/gpt-5", "GPT-5"),
  model("anthropic/claude-sonnet-4.5", "Claude Sonnet 4.5"),
];

async function mount(chosenId: string | null = null) {
  TestBed.configureTestingModule({
    imports: [ModelPicker],
    providers: [...provideI18n("it")],
  });
  const fixture = TestBed.createComponent(ModelPicker);
  fixture.componentRef.setInput("models", models);
  fixture.componentRef.setInput("modelId", chosenId);
  fixture.detectChanges();
  // The bundled catalogue arrives as a promise: the transloco view exists
  // only once that promise has settled.
  await fixture.whenStable();
  fixture.detectChanges();
  return fixture;
}

const rows = (fixture: Awaited<ReturnType<typeof mount>>) =>
  [...fixture.nativeElement.querySelectorAll("[data-testid=model-option]")]
    .map((row) => (row as HTMLElement).getAttribute("data-model-id"));

const field = (fixture: Awaited<ReturnType<typeof mount>>) =>
  fixture.nativeElement.querySelector("[data-testid=model-field]") as HTMLInputElement;

function type(fixture: Awaited<ReturnType<typeof mount>>, text: string) {
  fixture.componentInstance.open();
  fixture.componentInstance.filter(text);
  fixture.detectChanges();
}

describe("ModelPicker", () => {
  it("lists the models by name, whatever order they arrived in", async () => {
    const fixture = await mount();
    fixture.componentInstance.open();
    fixture.detectChanges();
    expect(rows(fixture)).toEqual([
      "anthropic/claude-3.7-sonnet",
      "anthropic/claude-sonnet-4.5",
      "openai/gpt-5",
    ]);
  });

  /** "sonn" sits inside both "Sonnet"s: the narrowing is by substring, on the name. */
  it("narrows as you type, on the name", async () => {
    const fixture = await mount();
    type(fixture, "claude sonn");
    expect(rows(fixture)).toEqual([
      "anthropic/claude-3.7-sonnet",
      "anthropic/claude-sonnet-4.5",
    ]);
  });

  /** On OpenRouter the id is the name people know a model by. */
  it("narrows on the id too", async () => {
    const fixture = await mount();
    type(fixture, "openai/");
    expect(rows(fixture)).toEqual(["openai/gpt-5"]);
  });

  /** Tokens in AND, so word order is not something anyone has to guess. */
  it("finds the same rows whatever order the words come in", async () => {
    const fixture = await mount();
    type(fixture, "sonnet claude");
    expect(rows(fixture)).toEqual([
      "anthropic/claude-3.7-sonnet",
      "anthropic/claude-sonnet-4.5",
    ]);
  });

  it("says how many of how many, so an empty list explains itself", async () => {
    const fixture = await mount();
    type(fixture, "claude");
    expect((fixture.nativeElement.querySelector("[data-testid=model-count]") as HTMLElement)
      .textContent).toContain("2");
    type(fixture, "nothing matches this");
    expect(rows(fixture)).toEqual([]);
    expect(fixture.nativeElement.querySelector("[data-testid=model-count]")).not.toBeNull();
  });

  it("shows the chosen model's name when it is closed", async () => {
    const fixture = await mount("openai/gpt-5");
    expect(field(fixture).value).toBe("GPT-5");
  });

  it("emits the model the arrows and Enter land on", async () => {
    const fixture = await mount();
    const emitted: string[] = [];
    fixture.componentInstance.chosen.subscribe((id: string) => emitted.push(id));

    fixture.componentInstance.open();
    fixture.componentInstance.move(1);      // second row
    fixture.componentInstance.take();
    expect(emitted).toEqual(["anthropic/claude-sonnet-4.5"]);
  });

  /**
   * The field is a view of the choice, not a form field: a box left reading
   * "claude sonn" while the project runs another model is a screen that lies.
   */
  it("puts the chosen name back when it is dismissed, choosing nothing", async () => {
    const fixture = await mount("openai/gpt-5");
    const emitted: string[] = [];
    fixture.componentInstance.chosen.subscribe((id: string) => emitted.push(id));

    type(fixture, "claude sonn");
    fixture.componentInstance.dismiss();
    fixture.detectChanges();

    expect(field(fixture).value).toBe("GPT-5");
    expect(emitted).toEqual([]);
  });

  /**
   * Escape leaves the focus in the field, so typing goes on — and it must
   * reopen the list. `filter()` is called directly, without the `open()` the
   * helper adds: that call is what the bug let stand in for.
   */
  it("reopens the list when typing after a dismissal", async () => {
    const fixture = await mount("openai/gpt-5");

    fixture.componentInstance.open();
    fixture.componentInstance.filter("claude sonn");
    fixture.componentInstance.dismiss();
    fixture.detectChanges();
    expect(rows(fixture)).toEqual([]);

    fixture.componentInstance.filter("gpt");
    fixture.detectChanges();
    expect(rows(fixture)).toEqual(["openai/gpt-5"]);
  });

  /** Enter only ever chooses what is on screen. */
  it("emits nothing when Enter lands while the list is closed", async () => {
    const fixture = await mount("openai/gpt-5");
    const emitted: string[] = [];
    fixture.componentInstance.chosen.subscribe((id: string) => emitted.push(id));

    fixture.componentInstance.open();
    fixture.componentInstance.move(1);
    fixture.componentInstance.take();
    expect(emitted).toEqual(["anthropic/claude-sonnet-4.5"]);

    // The choosing Enter closed the list; focus stays in the field.
    fixture.componentInstance.take();
    expect(emitted).toEqual(["anthropic/claude-sonnet-4.5"]);
  });
});
