import { TestBed } from "@angular/core/testing";
import { describe, expect, it, vi } from "vitest";
import it_IT from "../../../../../locales/it.json";
import type { TermRow } from "../../../../../shared/dto.js";
import { IpcService } from "../../core/ipc.service";
import { provideI18n } from "../../core/i18n";
import { Terms } from "./terms";

const terms: TermRow[] = [
  {
    id: "t1", source: "Rivendell", target: null, rule: "dnt", origin: "extracted",
    approval: "pending", occurrences: 4, sense: null,
    context: "The road to Rivendell was long.", note: null,
  },
  {
    id: "t2", source: "dwarf", target: "nano", rule: "must", origin: "extracted",
    approval: "pending", occurrences: 9, sense: null, context: "the dwarf spoke", note: null,
  },
];

/** A bridge that answers per channel, so a test can script one of them. */
function bridge(answers: Partial<Record<string, unknown>> = {}) {
  return vi.fn(async (channel: string, _payload?: unknown) => {
    if (channel in answers) return answers[channel];
    if (channel === "terms.list") return terms;
    if (channel === "glossaries.list") return [];
    return undefined;
  });
}

/** The main process's events, as a thing a test can fire. */
function bus() {
  const listeners: Record<string, Array<(payload: unknown) => void>> = {};
  return {
    on: (channel: string, listener: (payload: unknown) => void) => {
      (listeners[channel] ??= []).push(listener);
      return () => { listeners[channel] = (listeners[channel] ?? []).filter((l) => l !== listener); };
    },
    emit: (channel: string, payload: unknown) => {
      for (const listener of listeners[channel] ?? []) listener(payload);
    },
  };
}

function mount(invoke = bridge(), events = bus()) {
  TestBed.configureTestingModule({
    imports: [Terms],
    providers: [
      ...provideI18n("it"),
      { provide: IpcService, useValue: { invoke, on: events.on } },
    ],
  });
  const fixture = TestBed.createComponent(Terms);
  fixture.componentRef.setInput("projectId", "p1");
  return { fixture, invoke, events };
}

const calls = (invoke: ReturnType<typeof bridge>, channel: string) =>
  invoke.mock.calls.filter(([name]) => name === channel);

describe("Terms", () => {
  /*
   * The candidates are written when the extraction ends, and the gate is often
   * already on screen when that happens: without this it stays empty over a
   * book that has terms to decide.
   */
  it("asks again when the run says this project changed", async () => {
    const { fixture, invoke, events } = mount();
    await fixture.whenStable();
    const before = invoke.mock.calls.filter(([name]) => name === "terms.list").length;

    events.emit("project.changed", { id: "p1" });
    await fixture.whenStable();

    expect(invoke.mock.calls.filter(([name]) => name === "terms.list").length).toBe(before + 1);
  });

  it("shows each candidate with the sentence it came from", async () => {
    const { fixture } = mount();
    await fixture.whenStable();

    // A gate that shows only the bare word asks the user to recall a book
    // they may not have read.
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain("Rivendell");
    expect(text).toContain("The road to Rivendell was long.");
  });

  it("sends every decision in one call, not one call per term", async () => {
    const { fixture, invoke } = mount();
    await fixture.whenStable();

    await fixture.componentInstance.approveAll();

    const decided = calls(invoke, "terms.decide");
    expect(decided).toHaveLength(1);
    expect(decided[0]![1] as { decisions: unknown[] }).toMatchObject({
      decisions: [{ id: "t1" }, { id: "t2" }],
    });
  });

  it("asks for confirmation before a change that invalidates translations", async () => {
    const approved = terms.map((term) => ({ ...term, approval: "approved" as const }));
    const invoke = bridge({
      "terms.list": approved,
      "terms.previewInvalidation": {
        units: ["c1.xhtml#1", "c1.xhtml#3"], cost: { tokensIn: 100, tokensOut: 50 },
      },
    });
    const { fixture } = mount(invoke);
    await fixture.whenStable();

    await fixture.componentInstance.edit("t1", { target: "Forravalle" });
    await fixture.whenStable();
    fixture.detectChanges();

    // The count is on screen, and nothing has been committed yet.
    expect(fixture.nativeElement.textContent as string).toContain("2");
    expect(calls(invoke, "terms.decide")).toHaveLength(0);
  });

  /** A finished book with one approved term already restaged, and its warning up. */
  async function restaged(answers: Partial<Record<string, unknown>> = {}, refuse?: unknown) {
    const answer = bridge({
      "terms.list": terms.map((term) => ({ ...term, approval: "approved" as const })),
      "terms.previewInvalidation": {
        units: ["c1.xhtml#1", "c1.xhtml#3"], cost: { tokensIn: 100, tokensOut: 50 },
      },
      ...answers,
    });
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === "terms.decide" && refuse !== undefined) throw refuse;
      return answer(channel, payload);
    });
    const { fixture } = mount(invoke as unknown as ReturnType<typeof bridge>);
    await fixture.whenStable();
    await fixture.componentInstance.edit("t1", { target: "Forravalle", rule: "must" });
    fixture.detectChanges();
    const press = async (testid: string): Promise<void> => {
      (fixture.nativeElement as HTMLElement)
        .querySelector<HTMLButtonElement>(`[data-testid=${testid}]`)!.click();
      await fixture.whenStable();
      fixture.detectChanges();
    };
    return { fixture, invoke: invoke as unknown as ReturnType<typeof bridge>, press };
  }

  /**
   * Production break: the term was saved by one call and its translations
   * deleted by another, so a book could keep the first and lose the second.
   */
  it("sends the decision and the units it undoes in one call", async () => {
    const { invoke, press } = await restaged();

    await press("confirm-invalidation");

    expect(calls(invoke, "terms.decide")).toHaveLength(1);
    expect(calls(invoke, "terms.decide")[0]![1]).toMatchObject({
      projectId: "p1",
      decisions: [{ id: "t1", target: "Forravalle", rule: "must" }],
      retranslate: ["c1.xhtml#1", "c1.xhtml#3"],
    });
  });

  it("keeps the edit and the warning when the change is refused, and says why", async () => {
    const refusal = { code: "ENGINE_BUSY", fault: "config" };
    const { fixture, press } = await restaged({}, refusal);
    const told: unknown[] = [];
    fixture.componentInstance.refused.subscribe((error) => told.push(error));

    await press("confirm-invalidation");

    expect(told.at(-1)).toEqual(refusal);
    expect(fixture.componentInstance.edits()).toHaveProperty("t1");
    expect(fixture.nativeElement.querySelector("[data-testid=invalidation]")).not.toBeNull();
  });

  /** The last edit used to answer for all of them: the first term's units kept the old word. */
  it("counts every term changed, not only the last one touched", async () => {
    const { fixture, invoke } = await restaged();

    await fixture.componentInstance.edit("t2", { target: "gnomo" });

    expect(calls(invoke, "terms.previewInvalidation").at(-1)![1])
      .toMatchObject({ termIds: ["t1", "t2"] });
  });

  /** Approving the pending ones is another decision, and undoes nothing. */
  it("does not redo translations on the back of approving what was pending", async () => {
    const { fixture, invoke } = await restaged({
      "terms.list": [{ ...terms[0]!, approval: "approved" }, terms[1]!],
    });

    await fixture.componentInstance.approveAll();

    expect(calls(invoke, "terms.decide")[0]![1]).not.toHaveProperty("retranslate");
    expect(fixture.componentInstance.edits()).toHaveProperty("t1");
  });

  it("offers to go on only where there is a gate to go through", async () => {
    const { fixture } = mount();
    await fixture.whenStable();
    fixture.detectChanges();
    const button = (): Element | null =>
      fixture.nativeElement.querySelector("[data-testid=approve-gate]");
    expect(button()).toBeNull();

    fixture.componentRef.setInput("gate", true);
    fixture.detectChanges();
    expect(button()).not.toBeNull();
  });

  it("does not ask about invalidation for a term nothing was translated under", async () => {
    const { fixture, invoke } = mount();
    await fixture.whenStable();

    // Both fixtures are pending: editing one cannot undo work that never
    // happened, and asking would be a question with a known answer.
    await fixture.componentInstance.edit("t1", { target: "Forravalle" });

    expect(calls(invoke, "terms.previewInvalidation")).toHaveLength(0);
  });

  /** The approve button of a term already approved, pressed from its panel. */
  async function approvedAgain(gate = false) {
    const invoke = bridge({
      "terms.list": terms.map((term) => ({ ...term, approval: "approved" as const })),
      "terms.previewInvalidation": { units: ["c1.xhtml#1", "c1.xhtml#3"], cost: null },
    });
    const { fixture } = mount(invoke);
    fixture.componentRef.setInput("gate", gate);
    const press = async (testid: string): Promise<void> => {
      (fixture.nativeElement as HTMLElement)
        .querySelector<HTMLButtonElement>(`[data-testid=${testid}]`)!.click();
      await fixture.whenStable();
      fixture.detectChanges();
    };
    await fixture.whenStable();
    fixture.detectChanges();
    await press("edit-t2");
    await press("detail-approve-t2");
    return { fixture, invoke, press };
  }

  /**
   * Production break: half a book did not follow a changed term. Approving it
   * again and saving was the way to insist, and it was taken in silence: no
   * paragraph was redone and nothing said so.
   */
  it("offers to redo the paragraphs of a term approved a second time", async () => {
    const { invoke, press } = await approvedAgain();

    await press("confirm-invalidation");

    expect(calls(invoke, "terms.decide")[0]![1]).toMatchObject({
      decisions: [{ id: "t2", approval: "approved" }],
      retranslate: ["c1.xhtml#1", "c1.xhtml#3"],
    });
  });

  it("does not offer it at the gate, where nothing has been translated yet", async () => {
    const { fixture, invoke } = await approvedAgain(true);

    expect(calls(invoke, "terms.previewInvalidation")).toHaveLength(0);
    expect(fixture.nativeElement.querySelector("[data-testid=invalidation]")).toBeNull();
  });

  it("unblocks the machine only after the decisions are stored", async () => {
    const { fixture, invoke } = mount();
    await fixture.whenStable();
    fixture.componentInstance.decide("t1", "approved");

    await fixture.componentInstance.approveGate();

    const order = invoke.mock.calls.map(([channel]) => channel);
    expect(order.indexOf("terms.decide")).toBeLessThan(order.indexOf("run.approve"));
    expect(calls(invoke, "run.approve")[0]![1]).toMatchObject({ gate: "terms" });
  });

  it("writes no sentence of its own: every label comes from the catalogue", async () => {
    const { fixture } = mount();
    await fixture.whenStable();
    fixture.detectChanges();

    // Compared against the catalogue rather than searched for stray Italian:
    // a label typed into the template would not match, and a missing key
    // would render as the key itself.
    const text = fixture.nativeElement.textContent as string;
    const catalogue = it_IT as unknown as { terms: Record<string, string> };
    expect(text).toContain(catalogue.terms["approveAll"]);
    expect(text).toContain(catalogue.terms["title"]);
    expect(text).not.toContain("terms.");
  });
});
