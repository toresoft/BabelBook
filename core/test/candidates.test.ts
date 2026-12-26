import { describe, expect, it } from "vitest";
import { extractCandidates } from "../analyze/candidates.ts";
import { FakeBackend } from "./fake/backend.ts";
import type { LlmCall, LlmResult } from "../ports.ts";
import type { TranslationUnit } from "../epub/index.ts";

const units: TranslationUnit[] = Array.from({ length: 60 }, (_, i) => {
  const source = i % 2 === 0
    ? "Frodo walked to Rivendell at dawn"
    : "The dwarf sharpened his axe";
  return {
    id: `c1.xhtml#${i + 1}`, kind: "block" as const, doc: "c1.xhtml", ordinal: i + 1,
    range: [i * 40, i * 40 + source.length], source, raw: source, state: "translate" as const,
  };
});

const keep = `VERDICTS 2
[Rivendell] keep
[dwarf] keep
END`;

const answer = `TERMS 2
[t:Rivendell] rule=dnt note=place name
[t:dwarf] rule=must target=nano
END`;

const said = (text: string): LlmResult =>
  ({ text, tokensIn: 0, tokensOut: 0, reasoningTokens: 0, finishReason: "stop" });

/** The phrases are ruled on first and the survivors decided after: two questions, two answers. */
const asked = (sift: string, ...decide: string[]): FakeBackend => {
  const left = [...decide];
  return new FakeBackend((call: LlmCall) =>
    said(call.prompt.includes("VERDICTS") ? sift : (left.shift() ?? decide.at(-1)!)));
};

describe("extractCandidates", () => {
  it("reads the candidates and attaches the sentence they came from", async () => {
    const report = await extractCandidates({
      units, backend: asked(keep, answer), sourceLanguage: "en", targetLanguage: "it",
    });

    const rivendell = report.candidates.find((c) => c.source === "Rivendell")!;
    expect(rivendell).toMatchObject({ rule: "dnt", origin: "extracted", approval: "pending" });
    expect(rivendell.context).toContain("Rivendell");
    expect(rivendell.occurrences).toBeGreaterThan(1);
  });

  it("counts occurrences in the book, not in the answer", async () => {
    const report = await extractCandidates({
      units, backend: asked(keep, answer), sourceLanguage: "en", targetLanguage: "it",
    });
    expect(report.candidates.find((c) => c.source === "Rivendell")!.occurrences).toBe(30);
  });

  it("counts the word, and shows a sentence that uses it", async () => {
    const at = (n: number, source: string): TranslationUnit => ({ ...units[0]!, id: `c1.xhtml#${n}`, source });
    const report = await extractCandidates({
      units: [at(1, "The dwarfish hall"), at(2, "Dwarf bread"), at(3, "a dwarf and a dwarf")],
      backend: asked("VERDICTS 1\n[dwarf] keep\nEND", "TERMS 1\n[t:dwarf] rule=must target=nano\nEND"),
      sourceLanguage: "en", targetLanguage: "it",
    });
    expect(report.candidates[0]).toMatchObject({ occurrences: 3, context: "Dwarf bread" });
  });

  it("proposes a term once, however many times it was kept", async () => {
    const twice = `VERDICTS 3\n[Rivendell] keep\n[dwarf] keep\n[Rivendell] keep\nEND`;
    const report = await extractCandidates({
      units, backend: asked(twice, answer), sourceLanguage: "en", targetLanguage: "it",
    });
    expect(report.candidates.filter((c) => c.source === "Rivendell")).toHaveLength(1);
  });

  it("puts the user's description in the prompt", async () => {
    const backend = asked(keep, answer);
    await extractCandidates({
      units, backend, sourceLanguage: "en", targetLanguage: "it",
      description: "Second volume of a trilogy; Frodo is a hobbit, not a person",
    });
    expect(backend.prompts[0]).toContain("Second volume of a trilogy");
  });

  it("everything starts pending: nothing is approved by being proposed", async () => {
    const report = await extractCandidates({
      units, backend: asked(keep, answer), sourceLanguage: "en", targetLanguage: "it",
    });
    expect(report.candidates.every((c) => c.approval === "pending")).toBe(true);
  });

  it("abstains instead of guessing when nothing came back in the format", async () => {
    const report = await extractCandidates({
      units, sourceLanguage: "en", targetLanguage: "it",
      backend: asked("I think the main terms are Rivendell and dwarf.", answer),
    });
    expect(report).toMatchObject({ abstained: true, candidates: [] });
  });

  /**
   * The counting is exact and the sifting is not. A phrase that came back in a
   * spelling the book does not use cannot be looked for, cannot be counted and
   * cannot become a rule: the list it was drawn from is the list it has to be
   * in.
   */
  it("will not carry a phrase the count never saw", async () => {
    const backend = asked(`VERDICTS 2\n[Rivendell] keep\n[Numenor] keep\nEND`, answer);
    await extractCandidates({ units, backend, sourceLanguage: "en", targetLanguage: "it" });

    expect(backend.prompts[1]).toContain("TERM Rivendell");
    expect(backend.prompts[1]).not.toContain("Numenor");
  });

  /**
   * The regression this phase was rebuilt for. Three sampled windows read
   * 1.23% of a real book, and a term outside them — `elk`, twenty-two
   * occurrences — was never proposed, never approved, and came back as a
   * different animal for the length of the novel. What the book repeats is now
   * counted rather than glimpsed.
   */
  it("asks about a term no sampled window would have contained", async () => {
    const far: TranslationUnit[] = [
      ...units,
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `c1.xhtml#${100 + i}`, kind: "block" as const, doc: "c1.xhtml", ordinal: 100 + i,
        range: [0, 20] as [number, number], source: "An elk in the pass",
        raw: "An elk in the pass",
        state: "translate" as const,
      })),
    ];
    const backend = asked(keep, answer);
    await extractCandidates({ units: far, backend, sourceLanguage: "en", targetLanguage: "it" });

    expect(backend.prompts[0]).toContain("elk");
  });

  /**
   * The question the sifting asks. On a real book the category list — "proper
   * names, brands, technical terms" — kept the hangar and dropped `elk`,
   * `creek`, `trout`, `sled` and `deer`, none of which is any of those three.
   */
  it("asks about the risk, and says a common word can carry it", async () => {
    const backend = asked(keep, answer);
    await extractCandidates({ units, backend, sourceLanguage: "en", targetLanguage: "it" });

    const sift = backend.prompts[0]!;
    expect(sift).toContain("rendering the phrase two different ways would");
    expect(sift).toContain("A word can be perfectly common and still qualify");
  });

  /**
   * Production break: three sifting batches of four contributed nothing to a
   * real book, and `elk` — twenty-second of the second batch — was dropped by
   * a silence indistinguishable from a considered "none of these".
   */
  it("asks for a verdict on every phrase, so an empty answer cannot be written", async () => {
    const backend = asked(keep, answer);
    await extractCandidates({ units, backend, sourceLanguage: "en", targetLanguage: "it" });

    const sift = backend.prompts[0]!;
    expect(sift).toMatch(/Rule on every one of the \d+ phrases/);
    expect(sift).toMatch(/VERDICTS \d+/);
  });

  it("a phrase ruled no is not carried, whatever else the answer says", async () => {
    const backend = asked(`VERDICTS 2\n[Rivendell] keep\n[dwarf] no\nEND`, answer);
    await extractCandidates({ units, backend, sourceLanguage: "en", targetLanguage: "it" });

    expect(backend.prompts[1]).toContain("TERM Rivendell");
    expect(backend.prompts[1]).not.toContain("TERM dwarf");
  });

  it("says how many phrases went unruled instead of taking silence for a no", async () => {
    const logged: Array<{ code: string; detail?: unknown }> = [];
    await extractCandidates({
      units, backend: asked(keep, answer), sourceLanguage: "en", targetLanguage: "it",
      log: { record: (entry) => logged.push(entry) },
    });

    const incomplete = logged.find((entry) => entry.code === "sift-incomplete")!;
    expect(incomplete).toBeDefined();
    expect(incomplete.detail).toMatchObject({ unanswered: expect.any(Number) });
  });

  it("says a batch was unreadable rather than passing over it", async () => {
    const logged: Array<{ code: string }> = [];
    await extractCandidates({
      units, backend: asked("no idea, sorry", answer), sourceLanguage: "en", targetLanguage: "it",
      log: { record: (entry) => logged.push(entry) },
    });

    expect(logged.filter((entry) => entry.code === "sift-unreadable")).not.toHaveLength(0);
  });

  /**
   * Production break: twelve sifting batches of thirteen came back with the
   * envelope right and not one line matching a phrase, while the thirteenth
   * matched all hundred and twenty. A contract that asks a model to echo a
   * hundred and twenty arbitrary strings exactly will always have a spelling
   * nobody thought of.
   */
  it("reads a verdict through the furniture a model puts in front of it", async () => {
    const messy = `VERDICTS 2
1. [Rivendell] — keep
- dwarf: no
END`;
    const backend = asked(messy, answer);
    await extractCandidates({ units, backend, sourceLanguage: "en", targetLanguage: "it" });

    expect(backend.prompts[1]).toContain("TERM Rivendell");
    expect(backend.prompts[1]).not.toContain("TERM dwarf");
  });

  /**
   * The alternative on the table was throwing away a hundred and twenty
   * considered answers because the model numbered its lines instead of naming
   * them. Position is trusted only when the answer is exactly as long as the
   * question, which is the same count check that catches truncation.
   */
  it("falls back to position when the answer rules on everything and names nothing", async () => {
    const logged: Array<{ code: string; detail?: Record<string, unknown> }> = [];
    const backend = asked(`VERDICTS 2\n[1] no\n[2] keep\nEND`, answer);
    await extractCandidates({
      units, backend, sourceLanguage: "en", targetLanguage: "it",
      siftMaxPhrases: 2, log: { record: (entry) => logged.push(entry) },
    });

    expect(logged.some((entry) => entry.code === "sift-read-by-position")).toBe(true);
    // Nothing went unanswered: two phrases asked, two ruled on.
    expect(logged.some((entry) => entry.code === "sift-incomplete")).toBe(false);
    expect(backend.prompts.some((prompt) => prompt.includes("TERM "))).toBe(true);
  });

  it("puts what the model actually wrote on the record when nothing matches", async () => {
    const logged: Array<{ code: string; detail?: Record<string, unknown> }> = [];
    await extractCandidates({
      units, sourceLanguage: "en", targetLanguage: "it",
      backend: asked(`VERDICTS 1\n[Numenor] keep\nEND`, answer),
      log: { record: (entry) => logged.push(entry) },
    });

    const incomplete = logged.find((entry) => entry.code === "sift-incomplete")!;
    expect(String(incomplete.detail!.saw)).toContain("Numenor");
  });

  it("shows three passages per term, from parts of the book that are far apart", async () => {
    const backend = asked(`VERDICTS 1\n[Rivendell] keep\nEND`, answer);
    await extractCandidates({ units, backend, sourceLanguage: "en", targetLanguage: "it" });

    const decide = backend.prompts[1]!;
    const passages = decide.slice(decide.indexOf("TERM Rivendell")).split("\n")
      .filter((line) => line.startsWith("- "));
    expect(passages).toHaveLength(3);
  });

  it("shows fewer than three when the book has fewer", async () => {
    const scarce: TranslationUnit[] = ["A dwarf here", "A dwarf there"].map((source, i) => ({
      id: `c1.xhtml#${i}`, kind: "block" as const, doc: "c1.xhtml", ordinal: i,
      range: [0, source.length] as [number, number], source, raw: source,
      state: "translate" as const,
    }));
    const backend = asked(`VERDICTS 1\n[dwarf] keep\nEND`, `TERMS 1\n[t:dwarf] rule=must target=nano\nEND`);
    await extractCandidates({ units: scarce, backend, sourceLanguage: "en", targetLanguage: "it" });

    const decide = backend.prompts[1]!;
    expect(decide.split("\n").filter((line) => line.startsWith("- A dwarf"))).toHaveLength(2);
  });

  it("carries a term the model could not decide into the open questions", async () => {
    const withOpen = `TERMS 1
[t:Rivendell] rule=dnt note=place name
OPEN 1
[o:dwarf] a species or a surname here?
END`;
    const report = await extractCandidates({
      units, backend: asked(keep, withOpen), sourceLanguage: "en", targetLanguage: "it",
    });
    expect(report.open).toEqual([{ source: "dwarf", question: "a species or a surname here?" }]);
  });

  it("opens a question when two answers disagree on the same term", async () => {
    const asMust = `TERMS 1\n[t:Rivendell] rule=must target=Forravalle\nEND`;
    const asDnt = `TERMS 1\n[t:Rivendell] rule=dnt note=place name\nEND`;
    const report = await extractCandidates({
      units, sourceLanguage: "en", targetLanguage: "it",
      backend: asked(keep, asMust, asDnt),
      // Two terms kept, one per batch, so the same term can come back twice.
      decideMaxChars: 1,
    });

    expect(report.candidates.find((c) => c.source === "Rivendell")).toBeUndefined();
    expect(report.open[0]!.source).toBe("Rivendell");
  });

  it("keeps what one answer gave, even when another was malformed", async () => {
    const report = await extractCandidates({
      units, sourceLanguage: "en", targetLanguage: "it",
      backend: asked(keep, "sorry, no idea", answer),
      decideMaxChars: 1,
    });
    expect(report.abstained).toBe(false);
    expect(report.candidates.map((c) => c.source).sort()).toEqual(["Rivendell", "dwarf"]);
  });

  /**
   * Production break: on a real book the extraction proposed 21 renderings of
   * 51 in Chinese — nine of them `must`. Auto-acceptance approved every one,
   * and from then on each chunk carrying one of those sources arrived with an
   * instruction to render it in Chinese. Units so exposed came back with
   * ideograms twenty times more often than the rest: the model was not
   * forgetting the language, it was being told.
   */
  it("will not apply a rendering written in a script the target is not", async () => {
    const report = await extractCandidates({
      units,
      backend: asked(keep, `TERMS 2
[t:Rivendell] rule=must target=瑞文戴尔 note=place name
[t:dwarf] rule=must target=nano
END`),
      sourceLanguage: "en", targetLanguage: "it",
    });

    expect(report.candidates.map((c) => c.source)).toEqual(["dwarf"]);
    // Not dropped: a rendering nobody can apply is a question, and the screen
    // that shows open questions is where a person can settle it.
    expect(report.open.map((o) => o.source)).toEqual(["Rivendell"]);
    expect(report.open[0]!.question).toContain("Han");
  });

  /** A `dnt` keeps the source form, so there is no rendering to judge. */
  it("says nothing about a term that is to be left alone", async () => {
    const report = await extractCandidates({
      units,
      backend: asked(keep, "TERMS 1\n[t:Rivendell] rule=dnt note=place name\nEND"),
      sourceLanguage: "en", targetLanguage: "it",
    });

    expect(report.candidates.map((c) => c.source)).toEqual(["Rivendell"]);
  });

  /** The languages are named, not spelled as tags: "into it" is not a language. */
  it("names the languages in words the model can act on", async () => {
    const backend = asked(keep, answer);
    await extractCandidates({ units, backend, sourceLanguage: "en", targetLanguage: "it" });

    for (const prompt of backend.prompts) {
      expect(prompt).toContain("English");
      expect(prompt).toContain("Italian");
    }
  });

  it("discards a term the book does not contain, and says how many", async () => {
    const invented = `TERMS 1\n[t:Numenor] rule=dnt note=place name\nEND`;
    const report = await extractCandidates({
      units, backend: asked(keep, invented), sourceLanguage: "en", targetLanguage: "it",
    });

    expect(report.candidates).toEqual([]);
    expect(report.discarded).toBe(1);
  });

  it("refuses a must rule with nothing to render it as", async () => {
    const bad = `TERMS 1\n[t:dwarf] rule=must\nEND`;
    const report = await extractCandidates({
      units, backend: asked(keep, bad), sourceLanguage: "en", targetLanguage: "it",
    });
    expect(report).toMatchObject({ abstained: true, candidates: [] });
  });

  /** A book that was read and found to have no terms is not a book nobody read. */
  it("does not abstain when the sifting kept nothing", async () => {
    const report = await extractCandidates({
      units, backend: asked("VERDICTS 0\nEND", answer), sourceLanguage: "en", targetLanguage: "it",
    });
    expect(report).toMatchObject({ abstained: false, candidates: [] });
  });

  it("stops on an abort signal", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(extractCandidates({
      units, backend: asked(keep, answer), sourceLanguage: "en", targetLanguage: "it",
      signal: controller.signal,
    })).rejects.toThrow();
  });

  it("reports one step per question asked", async () => {
    const seen: Array<{ phase: string; done: number; total: number }> = [];
    await extractCandidates({
      units,
      // Answers nothing usable, for ever. The parsing fails on every batch,
      // and that is the point: the bar measures the questions asked, not the
      // answers understood.
      backend: new FakeBackend(() => said("nothing in the format")),
      sourceLanguage: "en",
      targetLanguage: "it",
      progress: { report: (p) => seen.push({ phase: p.phase, done: p.done, total: p.total }) },
    });

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((step) => step.phase === "candidates")).toBe(true);
    expect(seen.map((step) => step.done)).toEqual(seen.map((_, at) => at + 1));
    expect(seen[seen.length - 1]!.done).toBe(seen[seen.length - 1]!.total);
  });
});
