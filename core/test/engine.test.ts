import { describe, expect, it } from "vitest";
import { BabelError } from "../errors.ts";
import { translateChunk, translateUnits } from "../translate/engine.ts";
import { negotiatingBackend } from "../translate/negotiate.ts";
import { FakeBackend } from "./fake/backend.ts";
import { FakeStore, fakeStore } from "./fake/store.ts";
import type { Chunk } from "../translate/plan.ts";
import type { TranslationUnit } from "../epub/index.ts";

const unit = (n: number, source: string): TranslationUnit => ({
  id: `c1.xhtml#${n}`, kind: "block", doc: "c1.xhtml", ordinal: n,
  range: [n * 100, n * 100 + source.length], source, raw: source, state: "translate",
});

const chunk = (units: TranslationUnit[]): Chunk => ({
  units,
  context: {
    sourceLanguage: "en", targetLanguage: "it", before: [], after: [], interleaved: [],
    chapter: { doc: "c1.xhtml", position: 1, total: 1 },
  },
});

const ok = (body: string, count: number) => `UNITS ${count}\n${body}\nEND`;

const nullProgress = { report() {} };

/**
 * Answers the same text on every call, so a chunk that retries — or a unit the
 * answer never came back for — cannot run the fake out of script.
 */
const fakeBackend = (options: { structured?: boolean; answer: string }): FakeBackend =>
  new FakeBackend(() => ({
    text: options.answer,
    tokensIn: 0, tokensOut: 0, reasoningTokens: 0, finishReason: "stop" as const,
  }), options.structured === true);

describe("translateChunk", () => {
  /**
   * A provider that can impose the shape is not asked for it in words: the
   * schema travels with the call, and the instructions spend themselves on
   * the translation instead of on a header, a marker and a terminator.
   */
  it("asks a backend that can impose a shape for one, and asks the others in words", async () => {
    const withSchema = new FakeBackend(
      [JSON.stringify({ units: [{ id: "c1.xhtml#1", text: "Uno" }] })], true);
    const out = await translateChunk({
      chunk: chunk([unit(1, "One")]), terms: [], backend: withSchema,
    });

    expect(out.translated.get("c1.xhtml#1")).toBe("Uno");
    expect(withSchema.calls[0].schema).toBeDefined();
    expect(withSchema.calls[0].system).not.toContain("UNITS");
    expect(withSchema.prompts[0]).not.toContain("UNITS 1");

    const inWords = new FakeBackend([ok("[u:c1.xhtml#1]\nUno", 1)]);
    await translateChunk({ chunk: chunk([unit(1, "One")]), terms: [], backend: inWords });
    expect(inWords.calls[0].schema).toBeUndefined();
    expect(inWords.calls[0].system).toContain("UNITS");
  });

  it("asks again for a sentence that came back in the original, and says so", async () => {
    const backend = new FakeBackend([
      ok("[u:c1.xhtml#1]\nI smiled at him.\n[u:c1.xhtml#2]\nPoi uscì.", 2),
      ok("[u:c1.xhtml#1]\nGli sorrisi.", 1),
    ]);
    const out = await translateChunk({
      chunk: chunk([unit(1, "I smiled at him."), unit(2, "Then he left.")]), terms: [], backend,
    });

    expect(backend.prompts[1]).toContain("c1.xhtml#1: untranslated");
    expect(backend.prompts[1]).not.toContain("Then he left.\nEND");
    expect(out.translated.get("c1.xhtml#1")).toBe("Gli sorrisi.");
  });

  it("does not call a sentence translated when it never came back in the other language", async () => {
    const out = await translateChunk({
      chunk: chunk([unit(1, "I smiled at him.")]), terms: [],
      backend: fakeBackend({ answer: ok("[u:c1.xhtml#1]\nI smiled at him.", 1) }),
    });

    expect(out.attempts).toBe(3);
    expect(out.fellBack).toEqual([{ unitId: "c1.xhtml#1", reason: "untranslated" }]);
  });

  /** The levels hold whichever way the answer travelled. */
  const LONG = "A modern backup system should be automatic, comprehensive, versioned and tested.";

  it("asks again for a translation too short to be the whole paragraph, and says so", async () => {
    const whole = "Un sistema di backup moderno dovrebbe essere automatico, completo, versionato e verificato.";
    const backend = new FakeBackend([
      ok("[u:c1.xhtml#1]\nUn sistema di backup.\n[u:c1.xhtml#2]\nPoi uscì.", 2),
      ok(`[u:c1.xhtml#1]\n${whole}`, 1),
    ]);
    const out = await translateChunk({
      chunk: chunk([unit(1, LONG), unit(2, "Then he left.")]), terms: [], backend,
    });

    expect(backend.prompts[1]).toContain("c1.xhtml#1: misplaced");
    expect(backend.prompts[1]).not.toContain("Then he left.");
    expect(out.translated.get("c1.xhtml#1")).toBe(whole);
  });

  /**
   * Three answers of one mind are an answer. A paragraph put back into its own
   * language because we doubted a good translation of it would be our mistake,
   * in the middle of the page.
   */
  it("keeps a translation it doubts when the model stands by it", async () => {
    const backend = new FakeBackend(() => ({
      text: ok("[u:c1.xhtml#1]\nUn sistema di backup.", 1),
      tokensIn: 0, tokensOut: 0, reasoningTokens: 0, finishReason: "stop" as const,
    }));
    const out = await translateChunk({ chunk: chunk([unit(1, LONG)]), terms: [], backend });

    expect(out.attempts).toBe(3);
    expect(out.translated.get("c1.xhtml#1")).toBe("Un sistema di backup.");
    expect(out.fellBack).toEqual([]);
  });

  /**
   * A paragraph that is only told in the wrong tense is a translation. If what
   * comes after it is broken, it is still the best there is of it.
   */
  it("goes back to a translation it doubted when the ones after it are broken", async () => {
    const backend = new FakeBackend([
      ok("[u:c1.xhtml#1]\nUn sistema di backup.", 1), "nothing to read here", "nor here",
    ]);
    const out = await translateChunk({ chunk: chunk([unit(1, LONG)]), terms: [], backend });

    expect(out.translated.get("c1.xhtml#1")).toBe("Un sistema di backup.");
    expect(out.fellBack).toEqual([]);
  });

  it("asks again for a stretch told in the other past, and only for that", async () => {
    const units = [unit(1, "He nodded."), unit(2, "She smiled."), unit(3, "I took the gun."), unit(4, "It was cold.")];
    const backend = new FakeBackend([
      ok("[u:c1.xhtml#1]\nAnnuì.\n[u:c1.xhtml#2]\nSorrise.\n[u:c1.xhtml#3]\nTirai fuori il fucile.\n[u:c1.xhtml#4]\nFaceva freddo.", 4),
      ok("[u:c1.xhtml#1]\nHa annuito.\n[u:c1.xhtml#2]\nHa sorriso.\n[u:c1.xhtml#3]\nHo preso il fucile.", 3),
    ]);
    const asked = chunk(units);
    const out = await translateChunk({
      chunk: { ...asked, context: { ...asked.context, style: { past: "prossimo" } } }, terms: [], backend,
    });

    expect(backend.prompts[1]).toContain("c1.xhtml#1: wrong-tense");
    expect(backend.prompts[1]).not.toContain("[u:c1.xhtml#4]");
    expect([...out.translated.values()]).toEqual(["Faceva freddo.", "Ha annuito.", "Ha sorriso.", "Ho preso il fucile."]);
  });

  /** Cut short is not doubted, it is known: the budget ran out in the middle of it. */
  it("does not keep one that stopped because the answer did", async () => {
    const backend = new FakeBackend(() => ({
      text: `UNITS 1\n[u:c1.xhtml#1]\nUn sistema di`,
      tokensIn: 0, tokensOut: 0, reasoningTokens: 0, finishReason: "length" as const,
    }));
    const out = await translateChunk({ chunk: chunk([unit(1, LONG)]), terms: [], backend });

    expect(out.translated.size).toBe(0);
    expect(out.fellBack).toEqual([{ unitId: "c1.xhtml#1", reason: "cut-short" }]);
  });

  it("holds a schema answer to the same levels", async () => {
    const backend = new FakeBackend(
      [JSON.stringify({ units: [{ id: "c1.xhtml#1", text: "步骤四：遵守法规与隐私" }] }),
       JSON.stringify({ units: [{ id: "c1.xhtml#1", text: "Passo quattro: le norme" }] })], true);

    const out = await translateChunk({
      chunk: chunk([unit(1, "Step four: complying with the regulations")]),
      terms: [], backend,
    });

    expect(out.attempts).toBe(2);
    expect(backend.prompts[1]).toContain("wrong-script");
    expect(out.translated.get("c1.xhtml#1")).toBe("Passo quattro: le norme");
  });


  /**
   * The failure that cost a whole run: a catalogue saying the model can be
   * held to a shape, in front of an endpoint that cannot be asked to hold it
   * to one. Three phases were paid for, and the first chunk of the fourth
   * ended the run on a 400.
   *
   * Asked again in words instead. The refused call is not an attempt — no
   * translation was ever attempted — so a chunk does not spend a third of its
   * budget discovering a fact about the endpoint.
   */
  it("asks in words when the endpoint refuses to impose a shape", async () => {
    const refused = new BabelError("no shape here", {
      code: "PROVIDER_REFUSED_SHAPE", fault: "config",
    });
    let asked = 0;
    const endpoint = new FakeBackend((call) => {
      asked++;
      if (call.schema !== undefined) throw refused;
      return {
        text: ok("[u:c1.xhtml#1]\nUno", 1),
        tokensIn: 0, tokensOut: 0, reasoningTokens: 0, finishReason: "stop",
      };
    }, true);

    const backend = negotiatingBackend(endpoint, { classify: (error) => error as BabelError });
    const out = await translateChunk({ chunk: chunk([unit(1, "One")]), terms: [], backend });

    expect(out.translated.get("c1.xhtml#1")).toBe("Uno");
    expect(out.attempts).toBe(1);
    expect(asked).toBe(2);
    // The second went out under the other contract entire: no schema, and the
    // header the words themselves have to ask for.
    expect(endpoint.calls[1]!.schema).toBeUndefined();
    expect(endpoint.calls[1]!.system).toContain("UNITS");
  });

  /** A refusal that repeats is not an escape hatch: it ends the chunk. */
  it("gives up when the endpoint refuses the words as well", async () => {
    const refused = new BabelError("no", { code: "PROVIDER_REFUSED_SHAPE", fault: "config" });
    const backend = negotiatingBackend(
      new FakeBackend(() => { throw refused; }, true),
      { classify: (error) => error as BabelError },
    );

    await expect(translateChunk({ chunk: chunk([unit(1, "One")]), terms: [], backend }))
      .rejects.toThrow(refused);
  });

  it("accepts a good answer in one attempt", async () => {
    const out = await translateChunk({
      chunk: chunk([unit(1, "One"), unit(2, "Two")]), terms: [],
      backend: new FakeBackend([ok("[u:c1.xhtml#1]\nUno\n[u:c1.xhtml#2]\nDue", 2)]),
    });

    expect(out.attempts).toBe(1);
    expect(out.translated.get("c1.xhtml#2")).toBe("Due");
    expect(out.fellBack).toEqual([]);
  });

  it("keeps what the last answer looked like, for the units that fell back", async () => {
    const thinking = new FakeBackend(() => ({
      text: "Let me work through the passage before I answer.",
      tokensIn: 900, tokensOut: 4096, reasoningTokens: 4096, finishReason: "length",
    }));

    const out = await translateChunk({ chunk: chunk([unit(1, "One")]), terms: [], backend: thinking });

    expect(out.fellBack).toEqual([{ unitId: "c1.xhtml#1", reason: "exhausted" }]);
    expect(out.lastAnswer).toEqual({
      finishReason: "length",
      reasoningTokens: 4096,
      excerpt: "Let me work through the passage before I answer.",
    });
  });

  it("keeps only the opening of a long answer, not the whole of it", async () => {
    const long = "x".repeat(500);
    const backend = new FakeBackend(() => ({
      text: long, tokensIn: 1, tokensOut: 1, reasoningTokens: 0, finishReason: "stop",
    }));

    const out = await translateChunk({ chunk: chunk([unit(1, "One")]), terms: [], backend });

    expect(out.lastAnswer?.excerpt).toBe("x".repeat(200));
  });

  it("resends only the rejected unit, with the diagnosis", async () => {
    const backend = new FakeBackend([
      ok("[u:c1.xhtml#1]\nUno\n[u:c1.xhtml#2]\n", 2),
      ok("[u:c1.xhtml#2]\nDue", 1),
    ]);
    const out = await translateChunk({ chunk: chunk([unit(1, "One"), unit(2, "Two")]), terms: [], backend });

    expect(out.attempts).toBe(2);
    expect(out.translated.size).toBe(2);
    expect(backend.prompts[1]).toContain("c1.xhtml#2");
    expect(backend.prompts[1]).not.toContain("[u:c1.xhtml#1]");
    expect(backend.prompts[1]).toContain("empty-text");
  });

  it("falls a unit back to source when the attempts run out, and says why", async () => {
    const bad = ok("[u:c1.xhtml#1]\n", 1);
    const out = await translateChunk({
      chunk: chunk([unit(1, "One")]), terms: [], backend: new FakeBackend([bad, bad, bad]),
    });

    expect(out.translated.size).toBe(0);
    expect(out.fellBack).toEqual([{ unitId: "c1.xhtml#1", reason: "empty-text" }]);
    expect(out.attempts).toBe(3);
  });

  it("keeps asking for less when the answer was truncated", async () => {
    const backend = new FakeBackend((call) =>
      call.prompt.includes("UNITS 2")
        ? { text: "UNITS 2\n[u:c1.xhtml#1]\nUno\n[u:c1.xhtml#2]\nDu", tokensIn: 1, tokensOut: 1, reasoningTokens: 0, finishReason: "length" as const }
        : { text: ok("[u:c1.xhtml#2]\nDue", 1), tokensIn: 1, tokensOut: 1, reasoningTokens: 0, finishReason: "stop" as const });

    const out = await translateChunk({ chunk: chunk([unit(1, "One"), unit(2, "Two")]), terms: [], backend });
    expect(Object.fromEntries(out.translated)).toEqual({ "c1.xhtml#1": "Uno", "c1.xhtml#2": "Due" });
  });

  it("counts the tokens every attempt cost, not only the last", async () => {
    const backend = new FakeBackend((call) => ({
      text: call.prompt.includes("empty-text") ? ok("[u:c1.xhtml#1]\nUno", 1) : ok("[u:c1.xhtml#1]\n", 1),
      tokensIn: 10, tokensOut: 5, reasoningTokens: 0, finishReason: "stop" as const,
    }));
    const out = await translateChunk({ chunk: chunk([unit(1, "One")]), terms: [], backend });

    expect(out.tokensIn).toBe(20);
    expect(out.tokensOut).toBe(10);
  });

  it("sends only the terms the chunk contains", async () => {
    const backend = new FakeBackend([ok("[u:c1.xhtml#1]\nVerso Rivendell", 1)]);
    await translateChunk({
      chunk: chunk([unit(1, "To Rivendell")]), backend,
      terms: [
        { source: "Rivendell", rule: "dnt", origin: "glossary" },
        { source: "Mordor", rule: "dnt", origin: "glossary" },
      ],
    });

    expect(backend.prompts[0]).toContain("Rivendell");
    expect(backend.prompts[0]).not.toContain("Mordor");
  });

  it("stops on an abort signal instead of finishing the chunk", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(translateChunk({
      chunk: chunk([unit(1, "One")]), terms: [],
      backend: new FakeBackend([ok("[u:c1.xhtml#1]\nUno", 1)]), signal: controller.signal,
    })).rejects.toThrow();
  });
});

describe("translateUnits", () => {
  const run = (units: TranslationUnit[], backend: FakeBackend, store = new FakeStore(units)) =>
    translateUnits({
      units, store, backend, progress: { report() {} }, cacheKey: "k1",
      sourceLanguage: "en", targetLanguage: "it", concurrency: 1,
    });

  it("writes each unit as soon as it is confirmed, so a pause costs nothing", async () => {
    const store = new FakeStore();
    const units = [unit(1, "One"), unit(2, "Two")];
    await run(units, new FakeBackend([ok("[u:c1.xhtml#1]\nUno\n[u:c1.xhtml#2]\nDue", 2)]), store);

    expect((await store.translations("k1")).size).toBe(2);
  });

  it("skips what the cache already holds under the same key", async () => {
    const units = [unit(1, "One"), unit(2, "Two")];
    const store = new FakeStore(units);
    await store.putTranslation({
      unitId: "c1.xhtml#1", text: "Uno", cacheKey: "k1", attempts: 1, outcome: "translated",
    });
    const backend = new FakeBackend([ok("[u:c1.xhtml#2]\nDue", 1)]);
    await run(units, backend, store);

    expect(backend.prompts).toHaveLength(1);
    expect(backend.prompts[0]).not.toContain("[u:c1.xhtml#1]");
  });

  it("asks again for a unit that fell back, instead of taking it for done", async () => {
    const units = [unit(1, "One")];
    const store = new FakeStore(units);
    await store.putTranslation({
      unitId: "c1.xhtml#1", text: "One", cacheKey: "k1", attempts: 3, outcome: "fell-back",
    });
    const backend = new FakeBackend([ok("[u:c1.xhtml#1]\nUno", 1)]);
    await run(units, backend, store);

    expect(backend.prompts).toHaveLength(1);
    expect((await store.translations("k1")).get("c1.xhtml#1")?.text).toBe("Uno");
  });

  it("does not count a fallback it is about to retry as work already done", async () => {
    const units = [unit(1, "One")];
    const store = new FakeStore(units);
    await store.putTranslation({
      unitId: "c1.xhtml#1", text: "One", cacheKey: "k1", attempts: 3, outcome: "fell-back",
    });
    const bad = ok("[u:c1.xhtml#1]\n", 1);
    const summary = await run(units, new FakeBackend([bad, bad, bad]), store);

    expect(summary.units.translated).toBe(0);
    expect(summary.units.fellBack).toBe(1);
  });

  it("does not skip work held under another key", async () => {
    const units = [unit(1, "One")];
    const store = new FakeStore(units);
    await store.putTranslation({
      unitId: "c1.xhtml#1", text: "Autre", cacheKey: "k2", attempts: 1, outcome: "translated",
    });
    const backend = new FakeBackend([ok("[u:c1.xhtml#1]\nUno", 1)]);
    await run(units, backend, store);

    expect(backend.prompts).toHaveLength(1);
  });

  it("records a fallback as a degradation event", async () => {
    const store = new FakeStore();
    const bad = ok("[u:c1.xhtml#1]\n", 1);
    await run([unit(1, "One")], new FakeBackend([bad, bad, bad]), store);

    const event = store.events.find((e) => e.code === "unit-fell-back");
    expect(event?.severity).toBe("degradation");
    expect(event?.payload).toMatchObject({ unitId: "c1.xhtml#1" });
  });

  it("says in that event what the model answered, so exhausted is not the whole story", async () => {
    const store = new FakeStore();
    const thinking = new FakeBackend(() => ({
      text: "Thinking about it.",
      tokensIn: 900, tokensOut: 4096, reasoningTokens: 4096, finishReason: "length",
    }));
    await run([unit(1, "One")], thinking, store);

    const event = store.events.find((e) => e.code === "unit-fell-back");
    expect(event?.payload).toMatchObject({
      reason: "exhausted",
      finishReason: "length",
      reasoningTokens: 4096,
      excerpt: "Thinking about it.",
    });
  });

  it("counts a translation identical to the source instead of hiding it", async () => {
    const summary = await run([unit(1, "Frodo")], new FakeBackend([ok("[u:c1.xhtml#1]\nFrodo", 1)]));

    expect(summary.units.identical).toBe(1);
    expect(summary.units.translated).toBe(1);
  });

  it("counts what nobody translates, by state", async () => {
    const units = [
      unit(1, "One"),
      { ...unit(2, "x = 1"), state: "code" as const },
      { ...unit(3, "Brand"), state: "translate-no" as const },
    ];
    const summary = await run(units, new FakeBackend([ok("[u:c1.xhtml#1]\nUno", 1)]));

    expect(summary.units.total).toBe(3);
    expect(summary.notTranslated).toMatchObject({ code: 1, "translate-no": 1 });
  });

  it("reports progress as units are confirmed", async () => {
    const seen: number[] = [];
    await translateUnits({
      units: [unit(1, "One"), unit(2, "Two")], store: new FakeStore(),
      backend: new FakeBackend([ok("[u:c1.xhtml#1]\nUno\n[u:c1.xhtml#2]\nDue", 2)]),
      progress: { report: (p) => seen.push(p.done) },
      cacheKey: "k1", sourceLanguage: "en", targetLanguage: "it", concurrency: 1,
    });

    expect(seen.at(-1)).toBe(2);
  });

  it("adds up the tokens of the whole run", async () => {
    const backend = new FakeBackend((_call) => ({
      text: ok("[u:c1.xhtml#1]\nUno", 1), tokensIn: 7, tokensOut: 3, reasoningTokens: 0, finishReason: "stop" as const,
    }));
    const summary = await run([unit(1, "One")], backend);

    expect(summary).toMatchObject({ tokensIn: 7, tokensOut: 3 });
  });
});

describe("translateUnits and the registry of observed renderings", () => {
  it("records a declared rendering once both halves are visible", async () => {
    const store = fakeStore();
    const backend = fakeBackend({
      structured: true,
      answer: JSON.stringify({
        units: [{ id: "c1.xhtml#1", text: "La Contea è verde." }],
        names: [{ source: "Shire", target: "Contea" }],
      }),
    });

    await translateUnits({
      units: [unit(1, "The Shire is green."), unit(2, "Back to the Shire.")],
      store, backend, progress: nullProgress, cacheKey: "k1",
      sourceLanguage: "en", targetLanguage: "it",
    });

    expect(await store.observed("k1"))
      .toEqual([{ source: "Shire", target: "Contea", unitId: "c1.xhtml#1", occurrences: 2 }]);
  });

  it("does not record a rendering absent from the translation", async () => {
    const store = fakeStore();
    const backend = fakeBackend({
      structured: true,
      answer: JSON.stringify({
        units: [{ id: "c1.xhtml#1", text: "La Terra è verde." }],
        names: [{ source: "Shire", target: "Contea" }],
      }),
    });

    await translateUnits({
      units: [unit(1, "The Shire is green."), unit(2, "Back to the Shire.")],
      store, backend, progress: nullProgress, cacheKey: "k1",
      sourceLanguage: "en", targetLanguage: "it",
    });

    expect(await store.observed("k1")).toEqual([]);
  });

  it("sends an already observed rendering to a later chunk", async () => {
    const store = fakeStore();
    await store.putObserved("k1", {
      source: "Shire", target: "Contea", unitId: "c1.xhtml#1", occurrences: 9,
    });
    const backend = fakeBackend({ structured: true, answer: JSON.stringify({
      units: [{ id: "c1.xhtml#1", text: "La Contea è verde." }],
    }) });

    await translateUnits({
      units: [unit(1, "The Shire is green.")],
      store, backend, progress: nullProgress, cacheKey: "k1",
      sourceLanguage: "en", targetLanguage: "it",
    });

    expect(backend.lastPrompt).toContain(
      '- Shire: rendered as "Contea" elsewhere in this book',
    );
  });

  /**
   * The schema asks for names on every answer, and every chunk after the one
   * that settled a name is told the rendering in its preamble: re-declaring a
   * recorded rendering is the common case, not a disagreement. A warning for
   * it would fire on every remaining chunk of a real book and drown the one
   * signal the code exists for.
   */
  it("stays silent when a later chunk re-declares the recorded rendering", async () => {
    const shire = (n: number) => unit(n, `The Shire is green. ${"x".repeat(1000)}`);
    const answer = (ids: number[], rendering: string) => JSON.stringify({
      units: ids.map((n) => ({ id: `c1.xhtml#${n}`, text: `La ${rendering} è verde. ${"x".repeat(990)}` })),
      names: [{ source: "Shire", target: rendering }],
    });
    const store = fakeStore();
    // A window of 2048 tokens cuts the four units into two chunks, and one
    // worker keeps the second behind the first, so the second declaration
    // arrives at a registry that already holds it.
    const backend = new FakeBackend(
      [answer([1, 2], "Contea"), answer([3, 4], "Contea")], true);

    await translateUnits({
      units: [1, 2, 3, 4].map(shire), store, backend, progress: nullProgress, cacheKey: "k1",
      sourceLanguage: "en", targetLanguage: "it", concurrency: 1, contextWindowTokens: 2048,
    });

    expect(backend.prompts).toHaveLength(2);
    expect(store.events.filter((event) => event.code === "term-observed")).toHaveLength(1);
    expect(store.events.filter((event) => event.code === "term-unsettled")).toEqual([]);
  });

  it("warns when a later chunk renders the name differently", async () => {
    const shire = (n: number) => unit(n, `The Shire is green. ${"x".repeat(1000)}`);
    const answer = (ids: number[], rendering: string) => JSON.stringify({
      units: ids.map((n) => ({ id: `c1.xhtml#${n}`, text: `La ${rendering} è verde. ${"x".repeat(990)}` })),
      names: [{ source: "Shire", target: rendering }],
    });
    const store = fakeStore();
    const backend = new FakeBackend(
      [answer([1, 2], "Contea"), answer([3, 4], "Terra")], true);

    await translateUnits({
      units: [1, 2, 3, 4].map(shire), store, backend, progress: nullProgress, cacheKey: "k1",
      sourceLanguage: "en", targetLanguage: "it", concurrency: 1, contextWindowTokens: 2048,
    });

    const unsettled = store.events.filter((event) => event.code === "term-unsettled");
    expect(unsettled).toHaveLength(1);
    expect(unsettled[0]?.payload).toMatchObject({ source: "Shire", proposed: "Terra" });
  });
});

describe("translateUnits and the model's window", () => {
  // As long as what was asked: two letters for a thousand would be asked again.
  const answer = (ids: number[]) =>
    ok(ids.map((n) => `[u:c1.xhtml#${n}]\n${"y".repeat(1000)}${n}`).join("\n"), ids.length);
  const base = (units: TranslationUnit[]) => ({
    units, store: new FakeStore(units), progress: { report() {} }, cacheKey: "k1",
    sourceLanguage: "en", targetLanguage: "it", concurrency: 1,
  });

  it("cuts smaller chunks for a model with a small window", async () => {
    // Four units of a thousand characters: the default budget would send them
    // together, a 2048-token window cannot hold them and their answer.
    const units = [1, 2, 3, 4].map((n) => unit(n, "x".repeat(1000)));
    const tight = new FakeBackend([answer([1, 2]), answer([3, 4])]);

    await translateUnits({ ...base(units), backend: tight, contextWindowTokens: 2048 });

    expect(tight.prompts).toHaveLength(2);
    expect(tight.prompts[0]).toContain("c1.xhtml#1");
    expect(tight.prompts[0]).not.toContain("c1.xhtml#3");
  });

  it("does not merge everything just because the window is huge", async () => {
    // Eight thousand characters would fit a million-token window in one go;
    // the ceiling is six thousand, so two chunks is the honest cut.
    const units = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => unit(n, "x".repeat(1000)));
    const wide = new FakeBackend([answer([1, 2, 3, 4, 5, 6]), answer([7, 8])]);

    await translateUnits({ ...base(units), backend: wide, contextWindowTokens: 1_000_000 });

    expect(wide.prompts).toHaveLength(2);
    expect(wide.prompts[0]).not.toContain("c1.xhtml#7");
  });

  it("plans exactly as before when the window is unknown", async () => {
    const units = [1, 2, 3, 4].map((n) => unit(n, "x".repeat(1000)));
    const unknowing = new FakeBackend([answer([1, 2, 3, 4])]);

    await translateUnits({ ...base(units), backend: unknowing });

    expect(unknowing.prompts).toHaveLength(1);
  });
});

/**
 * The failure that used to leave the run in a state nobody could describe.
 *
 * `Promise.all` rejects on the first throw, but the workers behind it keep
 * taking chunks off the queue. What they wrote landed after the run had been
 * declared failed: translations for a run that was over, tokens after the last
 * usage message, a `run_event` on a closed run. Whoever pressed resume then
 * started from a state that was still moving.
 */
describe("a run whose backend fails", () => {
  it("stops every worker, and writes nothing after the failure", async () => {
    // Long on purpose: the brief's short sentences all fit one chunk, and one
    // chunk means one worker — nothing left running for the defect to show.
    // At a thousand characters each, the planner cuts eight chunks of five,
    // and the workers that survive a failure have somewhere to be stopped.
    const units = Array.from({ length: 40 }, (_, at) => ({
      id: `u${at}`, kind: "block" as const, doc: "c1.xhtml", ordinal: at,
      range: [at, at] as [number, number], state: "translate" as const,
      source: `sentence number ${at} ${"x".repeat(1000)}`,
      raw: `<p>sentence number ${at}</p>`,
    }));

    let calls = 0;
    const backend = {
      call: async () => {
        calls++;
        if (calls === 2) throw new Error("the provider went away");
        await new Promise((resume) => setTimeout(resume, 5));
        return {
          text: "", tokensIn: 1, tokensOut: 1, reasoningTokens: 0, finishReason: "stop" as const,
        };
      },
    };

    const written: string[] = [];
    const store = fakeStore({ onPutTranslation: (unitId: string) => written.push(unitId) });

    await expect(translateUnits({
      units, store, backend, concurrency: 4,
      progress: { report: () => {} },
      cacheKey: "k", sourceLanguage: "en", targetLanguage: "it",
    })).rejects.toThrow("the provider went away");

    const afterTheThrow = written.length;
    await new Promise((resume) => setTimeout(resume, 60));
    expect(written.length).toBe(afterTheThrow);
  });
});
