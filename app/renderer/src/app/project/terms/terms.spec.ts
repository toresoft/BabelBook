import { TestBed } from "@angular/core/testing";
import { beforeAll, describe, expect, it, vi } from "vitest";
import it_IT from "../../../../../locales/it.json";
import type { TermRow } from "../../../../../shared/dto.js";
import { IpcService } from "../../core/ipc.service";
import { provideI18n } from "../../core/i18n";
import { Terms } from "./terms";

const terms: TermRow[] = [
  {
    id: "t1", source: "Rivendell", target: null, rule: "dnt", origin: "extracted",
    approval: "pending", occurrences: 4, sense: null,
    context: "The road to Rivendell was long. Nobody had walked it in years.",
    excerpt: { before: "The road to ", term: "Rivendell", after: " was long." }, note: null,
  },
  {
    id: "t2", source: "dwarf", target: "nano", rule: "must", origin: "extracted",
    approval: "pending", occurrences: 1, sense: null, context: "the dwarf spoke",
    excerpt: { before: "the ", term: "dwarf", after: " spoke" }, note: null,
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

/** Every batch of decisions sent, in order. */
const decided = (invoke: ReturnType<typeof bridge>) =>
  calls(invoke, "terms.decide").map(([, payload]) => (payload as { decisions: unknown[] }).decisions);

const copy = it_IT.terms;

/** The screen as a person has it: painted, and pressed by what it shows. */
async function screen(options: {
  gate?: boolean; list?: TermRow[]; answers?: Partial<Record<string, unknown>>;
  refuse?: (channel: string) => unknown;
} = {}) {
  const answer = bridge({ ...(options.list === undefined ? {} : { "terms.list": options.list }), ...options.answers });
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    const refusal = options.refuse?.(channel);
    if (refusal !== undefined) throw refusal;
    return answer(channel, payload);
  }) as unknown as ReturnType<typeof bridge>;
  const { fixture, events } = mount(invoke);
  const left: number[] = [];
  fixture.componentInstance.left.subscribe((count) => left.push(count));
  fixture.componentRef.setInput("gate", options.gate ?? true);
  const settle = async (): Promise<void> => {
    await fixture.whenStable();
    fixture.detectChanges();
    await fixture.whenStable();
  };
  await settle();

  const root = fixture.nativeElement as HTMLElement;
  const get = <T extends HTMLElement = HTMLButtonElement>(testid: string): T | null =>
    root.querySelector<T>(`[data-testid="${testid}"]`);
  return {
    fixture, invoke, events, left, get, settle,
    rows: () => [...root.querySelectorAll("tbody tr")].map((row) => row.textContent ?? ""),
    press: async (testid: string): Promise<void> => {
      get(testid)!.click();
      await settle();
    },
    write: async (testid: string, value: string): Promise<void> => {
      const field = get<HTMLInputElement>(testid)!;
      field.value = value;
      field.dispatchEvent(new Event("change"));
      await settle();
    },
  };
}

beforeAll(() => {
  // jsdom has the element and not the method; what is tested here is what the
  // question says and does, and the browser's own half is for the e2e.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.open = false; };
});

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

  it("shows each candidate in the sentence it came from, and marks it there", async () => {
    const { get, rows } = await screen();

    // A gate that shows only the bare word asks the user to recall a book
    // they may not have read.
    expect(rows()[0]).toContain("The road to Rivendell was long.");
    expect(get("sentence-t1")!.querySelector("strong")!.textContent).toBe("Rivendell");
    // The rest of the paragraph is one press away, not in the row.
    expect(rows()[0]).not.toContain("Nobody had walked it in years.");
  });

  it("counts in the singular what is there once", async () => {
    const { rows } = await screen();

    expect(rows()[0]).toContain(copy.occurrences.replace("{{count}}", "4"));
    expect(rows()[1]).toContain(copy.occurrencesOne);
  });

  it("opens the whole paragraph from the term's own name", async () => {
    const { get, press } = await screen({ list: [{ ...terms[0]!, sense: "the valley" }] });

    await press("details-t1");

    expect(get("detail")!.textContent).toContain("Nobody had walked it in years.");
    expect(get("detail")!.textContent).toContain("the valley");
  });

  /**
   * The screen used to hold the decisions until a second button was pressed,
   * except for "approve all", which did not wait: the same verdict was stored
   * or lost depending on how it had been given.
   */
  it("stores a verdict as it is given", async () => {
    const { invoke, press, get } = await screen();

    await press("approve-t1");
    await press("reject-t2");

    expect(decided(invoke)).toEqual([[{ id: "t1", approval: "approved" }], [{ id: "t2", approval: "rejected" }]]);
    expect(get("approve-t1")!.textContent).toContain(copy.approved);
    expect(get("reject-t2")!.textContent).toContain(copy.rejected);
    // A term nobody will impose has no rendering to write.
    expect(get("target-t2")).toBeNull();
    expect(calls(invoke, "run.approve")).toHaveLength(0);
  });

  it.each(["approve", "reject"])("takes a verdict back when %s is pressed twice", async (act) => {
    const { invoke, press, get } = await screen();

    await press(`${act}-t2`);
    await press(`${act}-t2`);

    expect(decided(invoke).at(-1)).toEqual([{ id: "t2", approval: "pending" }]);
    expect(get("approve-t2")!.textContent).toContain(copy.approve);
    expect(get("reject-t2")!.textContent).toContain(copy.reject);
  });

  it("keeps the last word of two presses made before the first was stored", async () => {
    const waiting: Array<() => void> = [];
    const answer = bridge();
    const { fixture } = mount(vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === "terms.decide") await new Promise<void>((resolve) => { waiting.push(resolve); });
      return answer(channel, payload);
    }) as unknown as ReturnType<typeof bridge>);
    fixture.componentRef.setInput("gate", true);
    await fixture.whenStable();
    const shown = () => fixture.componentInstance.seen().find((term) => term.id === "t1")!.approval;

    const first = fixture.componentInstance.decide("t1", "approved");
    const second = fixture.componentInstance.decide("t1", "rejected");
    waiting[0]!();
    await first;
    expect(shown()).toBe("rejected");

    waiting[1]!();
    await second;
    expect(shown()).toBe("rejected");
    expect(fixture.componentInstance.edits()).toEqual({});
  });

  it("writes a rendering without deciding about the term", async () => {
    const { invoke, write, get } = await screen();

    await write("target-t2", "gnomo");

    expect(decided(invoke)).toEqual([[{ id: "t2", approval: "pending", target: "gnomo" }]]);
    expect(get<HTMLInputElement>("target-t2")!.value).toBe("gnomo");
  });

  it("offers a rendering only to a term that has one", async () => {
    const { invoke, write, get } = await screen();
    expect(get("target-t1")).toBeNull();

    await write("rule-t1", "must");

    expect(decided(invoke)).toEqual([[{ id: "t1", approval: "pending", rule: "must" }]]);
    expect(get("target-t1")).not.toBeNull();
  });

  it("asks nothing about a change made at the gate, where nothing is translated yet", async () => {
    const { invoke, press, write } = await screen();

    await press("approve-t2");
    await write("target-t2", "gnomo");

    expect(calls(invoke, "terms.previewInvalidation")).toHaveLength(0);
    expect(decided(invoke).at(-1)).toEqual([{ id: "t2", approval: "approved", target: "gnomo" }]);
  });

  it("sends every decision in one call, not one call per term", async () => {
    const { invoke, press } = await screen();

    await press("approve-all");

    expect(decided(invoke)).toEqual([[{ id: "t1", approval: "approved" }, { id: "t2", approval: "approved" }]]);
  });

  it("gives back the terms approved together, and only those", async () => {
    const { invoke, press, get } = await screen({
      list: [...terms, { ...terms[1]!, id: "t3", source: "elf", approval: "approved" }],
    });
    expect(get("undo")).toBeNull();

    await press("approve-all");
    expect(get("terms-left")!.textContent).toContain(copy.approvedNow.replace("{{count}}", "2"));
    await press("undo");

    expect(decided(invoke).at(-1)).toEqual([{ id: "t1", approval: "pending" }, { id: "t2", approval: "pending" }]);
    expect(get("undo")).toBeNull();
  });

  it("narrows to what is left and to what is decided, as the verdicts are given", async () => {
    const { press, rows, get } = await screen();
    await press("approve-t1");

    await press("filter-left");
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain("dwarf");

    await press("approve-t2");
    expect(rows()).toHaveLength(0);
    expect(get("terms-empty")!.textContent).toContain(copy.allDecided);

    await press("show-all");
    expect(rows()).toHaveLength(2);
  });

  it("tells how many terms wait, to whoever shows the tab", async () => {
    const { left, press } = await screen();
    expect(left.at(-1)).toBe(2);

    await press("approve-t1");
    expect(left.at(-1)).toBe(1);
  });

  describe("going on", () => {
    it("goes at once when every term has a verdict", async () => {
      const { invoke, press, get } = await screen({ list: terms.map((term) => ({ ...term, approval: "rejected" as const })) });

      await press("approve-gate");

      expect(get("ask")).toBeNull();
      expect(calls(invoke, "run.approve")).toEqual([["run.approve", { projectId: "p1", gate: "terms" }]]);
    });

    /**
     * Production break: eleven terms nobody had decided, one press, and the
     * book went on without any of them and without a word.
     */
    it("says which terms have no verdict before it goes on without them", async () => {
      const { invoke, press, get } = await screen();

      await press("approve-gate");

      expect(calls(invoke, "run.approve")).toHaveLength(0);
      expect(get("ask")!.textContent).toContain(copy.ask.title.replace("{{count}}", "2"));
      expect(get("ask")!.textContent).toContain("Rivendell, dwarf");
    });

    it("approves them all and goes on, when that is the answer", async () => {
      const { invoke, press } = await screen();
      await press("approve-gate");
      await press("ask-approve");

      const order = invoke.mock.calls.map(([channel]) => channel);
      expect(decided(invoke)).toEqual([[{ id: "t1", approval: "approved" }, { id: "t2", approval: "approved" }]]);
      expect(order.indexOf("terms.decide")).toBeLessThan(order.indexOf("run.approve"));
    });

    it("goes on without them, when that is the answer", async () => {
      const { invoke, press } = await screen();
      await press("approve-gate");
      await press("ask-go");

      expect(decided(invoke)).toEqual([]);
      expect(calls(invoke, "run.approve")).toHaveLength(1);
    });

    it("stays where it was, when the reader goes back to the terms", async () => {
      const { invoke, press, get } = await screen();
      await press("approve-gate");
      await press("ask-back");

      expect(get("ask")).toBeNull();
      expect(calls(invoke, "run.approve")).toHaveLength(0);
    });

    /** The verdict was lost and the book went on as if it had been given. */
    it("does not go on over a verdict that could not be stored", async () => {
      let broken = true;
      const { invoke, press, get } = await screen({
        list: [terms[0]!],
        refuse: (channel) => channel === "terms.decide" && broken ? { code: "DATABASE_BUSY" } : undefined,
      });

      await press("approve-t1");
      expect(get("terms-failure")!.textContent).toContain(copy.failed);
      await press("approve-gate");
      expect(calls(invoke, "run.approve")).toHaveLength(0);

      broken = false;
      await press("retry");
      expect(get("terms-failure")).toBeNull();
      await press("approve-gate");
      expect(calls(invoke, "run.approve")).toHaveLength(1);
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

    await fixture.componentInstance.edit("t1", { target: "Forravalle", rule: "must" });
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

  it("goes back to the rendering that was there when the change is called off", async () => {
    const { fixture, invoke, press } = await restaged();

    await press("dismiss-invalidation");

    expect(fixture.componentInstance.edits()).toEqual({});
    expect(fixture.nativeElement.querySelector("[data-testid=target-t1]")).toBeNull();
    expect(calls(invoke, "terms.decide")).toHaveLength(0);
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
    await press("approve-t2");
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

  it("writes no sentence of its own: every label comes from the catalogue", async () => {
    const { fixture } = mount();
    await fixture.whenStable();
    fixture.detectChanges();

    // Compared against the catalogue rather than searched for stray Italian:
    // a label typed into the template would not match, and a missing key
    // would render as the key itself.
    const text = fixture.nativeElement.textContent as string;
    const catalogue = it_IT as unknown as { terms: Record<string, string> };
    expect(text).toContain(catalogue.terms["approveRest"]!.replace("{{count}}", "2"));
    expect(text).toContain(catalogue.terms["title"]);
    expect(text).not.toContain("terms.");
  });
});
