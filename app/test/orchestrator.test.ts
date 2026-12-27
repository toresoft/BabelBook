import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { BabelError } from "../../core/errors.ts";
import type { TranslationUnit } from "../../core/epub/index.ts";
import type { LlmBackend, LlmCall, LlmResult, LogRecord } from "../../core/ports.ts";
import { FakeBackend } from "../../core/test/fake/backend.ts";
import { FakeStore, fakeStore } from "../../core/test/fake/store.ts";
import { createProjectActor } from "../../core/workflow/project.machine.ts";
import { loadMigrations, migrate, openDatabase } from "../main/db/open.ts";
import { SqliteProjectStore } from "../main/db/store.ts";
import {
  makeMachineHost, restoreRunningProjects, USER_EVENTS,
} from "../main/run/machine-host.ts";
import { enterState, statesOf } from "../main/run/states.ts";
import { candidatesKey } from "../main/run/candidates-key.ts";
import { codeIndexKey } from "../main/run/code-index-key.ts";
import { makeEngineRunner, reconcile, runProject } from "../main/run/orchestrator.ts";
import type { EngineMessage, RunConfig } from "../shared/run.ts";

const unit = (n: number, source = `Sentence ${n}`): TranslationUnit => ({
  id: `c1.xhtml#${n}`,
  kind: "block",
  doc: "c1.xhtml",
  ordinal: n,
  range: [n * 100, n * 100 + 20],
  source,
  raw: source,
  state: "translate",
});

const config = (overrides: Partial<RunConfig> = {}): RunConfig => ({
  projectId: "p1",
  cacheKey: "k1",
  sourceLanguage: "en",
  targetLanguage: "it",
  autoAcceptTerms: false,
  autoAcceptExclusions: false,
  concurrency: 1,
  // Settled, with nothing to say: the question about it is one test's business,
  // and the others count what a phase asks.
  style: { past: "", reader: "", tone: "" },
  ...overrides,
});

/**
 * Two units that say the same thing.
 *
 * The terms phase counts what the book repeats, so a book of one sentence has
 * nothing to ask about and asks nothing. A test about what that phase spends,
 * asks or gates on needs a book that repeats something.
 */
const repeating = (): TranslationUnit[] =>
  [unit(1, "They reached Rivendell."), unit(2, "They reached Rivendell.")];

function scriptedReply(call: LlmCall): LlmResult {
  if (call.prompt.includes("VERDICTS")) {
    return { text: "VERDICTS 0\nEND", tokensIn: 10, tokensOut: 5, reasoningTokens: 0, finishReason: "stop" };
  }
  if (call.prompt.includes("TERMS")) {
    return { text: "TERMS 0\nEND", tokensIn: 10, tokensOut: 5, reasoningTokens: 0, finishReason: "stop" };
  }
  if (call.prompt.includes("#CODEINDEX")) {
    // The verdicts have to match the batch the question asked about: an
    // answer of the wrong length is rejected and retried, and a test that
    // counts prompts would be counting retries.
    const header = /#CODEINDEX v1 batch=(\S+) count=(\d+)/.exec(call.prompt)!;
    const verdicts = Array.from({ length: Number(header[2]) }, (_, at) => `[${at + 1}] translate`);
    return {
      text: [`#CODEVERDICT v1 batch=${header[1]} count=${header[2]}`, ...verdicts, "@end"].join("\n"),
      tokensIn: 10,
      tokensOut: 5,
      reasoningTokens: 0,
      finishReason: "stop",
    };
  }
  return {
    text: "UNITS 1\n[u:c1.xhtml#1]\nFrase 1\nEND",
    tokensIn: 10,
    tokensOut: 5,
    reasoningTokens: 0,
    finishReason: "stop",
  };
}

const scriptedBackend = (): FakeBackend => new FakeBackend(scriptedReply);

function collect(): { seen: EngineMessage[]; emit: (message: EngineMessage) => void } {
  const seen: EngineMessage[] = [];
  return { seen, emit: (message) => seen.push(message) };
}

function database(): DatabaseSync {
  const db = openDatabase(":memory:");
  migrate(db, loadMigrations("app/main/db/migrations"));
  return db;
}

function insertProject(db: DatabaseSync, state = "ready", snapshot: unknown = null): void {
  db.prepare(`
    INSERT INTO project (
      id, filename, title, workspace_path, source_sha256, created_at,
      source_language, target_language, state, machine_snapshot
    ) VALUES ('p1','a.epub','A','/w','h','2026-08-24','en','it',?,?)
  `).run(state, snapshot === null ? null : JSON.stringify(snapshot));
}

describe("runProject", () => {
  // Production break: phase code ignores waiting-terms and starts model-backed code indexing or translation.
  // Production break: the summary a gate returns counts a stored fallback as a translation.
  it("does not report a held fallback as translated when it stops at a gate", async () => {
    const store = new FakeStore([unit(1)]);
    await store.putTranslation({
      unitId: "c1.xhtml#1", text: "Frase 1", cacheKey: "k1", attempts: 3, outcome: "fell-back",
    });
    const { emit } = collect();

    const summary = await runProject({
      store,
      backend: scriptedBackend(),
      config: config(),
      emit,
      signal: new AbortController().signal,
    });

    expect(summary.units.translated).toBe(0);
    expect(summary.units.fellBack).toBe(1);
  });

  it("returns at the terms gate without spending on a later phase", async () => {
    const store = new FakeStore(repeating());
    const backend = scriptedBackend();
    const { seen, emit } = collect();

    await runProject({
      store,
      backend,
      config: config(),
      emit,
      signal: new AbortController().signal,
    });

    expect(seen).toContainEqual({ type: "gate", gate: "terms" });
    expect(seen).toContainEqual({ type: "transition", event: "TERMS_READY" });
    expect(backend.prompts).toHaveLength(1);
    expect(backend.prompts[0]).toContain("VERDICTS");
    expect((await store.translations("k1")).size).toBe(0);
  });

  // Production break: a paid non-empty candidate report disappears before the user can review it.
  it("persists a non-empty candidate report as pending before the manual terms gate", async () => {
    const store = new FakeStore(repeating());
    const backend = new FakeBackend((call) => ({
      text: call.prompt.includes("VERDICTS")
        ? "VERDICTS 1\n[Rivendell] keep\nEND"
        : "TERMS 1\n[t:Rivendell] rule=dnt note=proper name\nOPEN 0\nEND",
      tokensIn: 10,
      tokensOut: 5,
      reasoningTokens: 0,
      finishReason: "stop",
    }));

    await runProject({
      store,
      backend,
      config: config(),
      emit: collect().emit,
      signal: new AbortController().signal,
    });

    expect(await store.candidateReport(candidatesKey("k1"))).toMatchObject({
      candidates: [{
        source: "Rivendell", approval: "pending", occurrences: 2,
        context: "They reached Rivendell.",
      }],
    });
    expect(await store.terms()).toEqual([]);
  });

  // Production break: either auto-accept guard is ignored, or translation writes no progress/result.
  it("walks both automatic gates, translates, and hands composition off", async () => {
    const store = new FakeStore([unit(1)]);
    const { seen, emit } = collect();

    const summary = await runProject({
      store,
      backend: scriptedBackend(),
      config: config({ autoAcceptTerms: true, autoAcceptExclusions: true }),
      emit,
      signal: new AbortController().signal,
    });

    expect(seen.filter((message) => message.type === "gate")).toEqual([]);
    expect(seen).toContainEqual({ type: "progress", phase: "translate", done: 1, total: 1 });
    expect(seen).toContainEqual({ type: "phase", phase: "compose" });
    expect(seen.filter((message) => message.type === "transition")).toEqual([
      { type: "transition", event: "TERMS_READY" },
      { type: "transition", event: "CODE_INDEXED" },
      { type: "transition", event: "TRANSLATED" },
    ]);
    expect((await store.translations("k1")).get("c1.xhtml#1")?.text).toBe("Frase 1");
    expect(summary.units).toEqual({ total: 1, translated: 1, fellBack: 0, identical: 0 });
  });

  /**
   * Production break: the form asks what there is to know about the book and
   * promises the translation reads it. The core did, and nothing handed it
   * over: a run started with whatever the reader had written left behind.
   */
  it("tells the terms questions and the translation what the reader wrote about the book", async () => {
    const backend = new FakeBackend((call) => {
      if (call.prompt.includes("VERDICTS")) {
        const listed = call.prompt.split("\n").flatMap((line) => /^- (.+) \(\d+\)$/.exec(line)?.[1] ?? []);
        const verdicts = listed.map((phrase) => `[${phrase}] ${phrase === "Rivendell" ? "keep" : "no"}`);
        return {
          text: [`VERDICTS ${listed.length}`, ...verdicts, "END"].join("\n"),
          tokensIn: 1, tokensOut: 1, reasoningTokens: 0, finishReason: "stop",
        };
      }
      return scriptedReply(call);
    });

    await runProject({
      store: new FakeStore(repeating()),
      backend,
      config: config({
        autoAcceptTerms: true, autoAcceptExclusions: true,
        description: "A satire told by a tired notary.",
      }),
      emit: collect().emit,
      signal: new AbortController().signal,
    });

    const asked = (what: string) => backend.calls.filter((call) => call.prompt.includes(what));
    const told = (what: string) => asked(what).map((call) =>
      call.prompt.includes("A satire told by a tired notary."));
    expect(told("VERDICTS")).toEqual([true]);
    expect(told("TERMS <count>")).toEqual([true]);
    expect(told("UNITS 2").length).toBeGreaterThan(0);
    expect(told("[u:c1.xhtml#").every(Boolean)).toBe(true);
  });

  describe("the style of the book", () => {
    const styled = (answer = "STYLE\npast: remoto\nreader: none\ntone: asciutto\nEND") =>
      new FakeBackend((call) => call.prompt.includes("\nSTYLE\n")
        ? { text: answer, tokensIn: 7, tokensOut: 3, reasoningTokens: 0, finishReason: "stop" as const }
        : scriptedReply(call));
    const run = async (backend: LlmBackend, store: FakeStore, over: Partial<RunConfig> = {}) => {
      const { seen, emit } = collect();
      await runProject({
        store, backend, emit, signal: new AbortController().signal, sleep: async () => {},
        config: config({ autoAcceptTerms: true, autoAcceptExclusions: true, style: {}, ...over }),
      });
      return seen;
    };
    const questions = (backend: FakeBackend) =>
      backend.prompts.filter((prompt) => prompt.includes("\nSTYLE\n"));

    it("is settled before the first page, written down, and told to every request", async () => {
      const backend = styled();
      const store = new FakeStore([unit(1)]);
      await run(backend, store);

      expect(questions(backend)).toHaveLength(1);
      expect(store.style).toEqual({ past: "remoto", reader: "", tone: "asciutto" });
      expect(store.events).toContainEqual({
        code: "style-decided", severity: "info", payload: { past: "remoto", reader: "", tone: "asciutto" },
      });
      const translating = backend.prompts.filter((prompt) => prompt.includes("[u:c1.xhtml#1]"));
      expect(translating.length).toBeGreaterThan(0);
      expect(translating.every((prompt) => prompt.includes("passato remoto"))).toBe(true);
    });

    it("is not asked about when the reader has settled it, and is told all the same", async () => {
      const backend = styled();
      const store = new FakeStore([unit(1)]);
      await run(backend, store, { style: { past: "prossimo", reader: "", tone: "" } });

      expect(questions(backend)).toEqual([]);
      expect(store.style).toBeUndefined();
      expect(backend.prompts.at(-1)).toContain("passato prossimo");
    });

    /** Half a book in one voice is not helped by settling another for the rest. */
    it("is not settled for a book already begun, nor for one only being completed", async () => {
      const begun = new FakeStore([unit(1), unit(2)]);
      await begun.putTranslation({
        unitId: "c1.xhtml#2", text: "Frase 2", cacheKey: "k1", attempts: 1, outcome: "translated",
      });
      const one = styled();
      await run(one, begun);
      const two = styled();
      await run(two, new FakeStore([unit(1)]), { onlyMissing: true });

      expect([...questions(one), ...questions(two)]).toEqual([]);
    });

    it("stops nothing when the answer says nothing", async () => {
      const store = new FakeStore([unit(1)]);
      await run(styled("I would rather not."), store);

      expect(store.style).toBeUndefined();
      expect(store.events.filter((event) => event.code === "style-decided")).toEqual([]);
      expect((await store.translations("k1")).size).toBe(1);
    });

    /** The book can do without; what it cannot do without will say so itself. */
    it("stops nothing when the model refuses the question, and stops for a key that is wrong", async () => {
      const failing = (fault: "refused" | "config"): LlmBackend => ({
        call: async (call) => {
          if (call.prompt.includes("\nSTYLE\n")) throw new BabelError("no", { code: "X", fault });
          return scriptedReply(call);
        },
      });
      const store = new FakeStore([unit(1)]);
      await run(failing("refused"), store);
      expect((await store.translations("k1")).size).toBe(1);

      await expect(run(failing("config"), new FakeStore([unit(1)]))).rejects.toMatchObject({ fault: "config" });
    });
  });

  /**
   * The run opens with a phase the screen can name. Without it the first
   * message the screen ever gets is `candidates`, the second of the six
   * phases a run declares, and a bar counting them starts already filled.
   */
  it("names the phase it opens with, before any model is asked", async () => {
    const store = new FakeStore([unit(1)]);
    const { seen, emit } = collect();

    await runProject({
      store,
      backend: scriptedBackend(),
      config: config({ autoAcceptTerms: true, autoAcceptExclusions: true }),
      emit,
      signal: new AbortController().signal,
    });

    expect(seen[0]).toEqual({ type: "phase", phase: "analyze" });
  });

  // Production break: orchestration omits the exclusions gate after code indexing.
  it("returns at the code gate before translation", async () => {
    const store = new FakeStore(repeating());
    const backend = scriptedBackend();
    const { seen, emit } = collect();

    await runProject({
      store,
      backend,
      config: config({ autoAcceptTerms: true }),
      emit,
      signal: new AbortController().signal,
    });

    expect(seen).toContainEqual({ type: "gate", gate: "code" });
    expect(backend.prompts).toHaveLength(2);
    expect(backend.prompts.some((prompt) => prompt.includes("UNITS"))).toBe(false);
  });

  // Production break: the orchestrator forgets to pass the held cache set into translation planning.
  it("does not ask the model again for a cached unit", async () => {
    const store = new FakeStore([unit(1)]);
    await store.putTranslation({
      unitId: "c1.xhtml#1",
      text: "Frase 1",
      cacheKey: "k1",
      attempts: 1,
      outcome: "translated",
    });
    const backend = scriptedBackend();

    await runProject({
      store,
      backend,
      config: config({ autoAcceptTerms: true, autoAcceptExclusions: true }),
      emit: collect().emit,
      signal: new AbortController().signal,
    });

    expect(backend.prompts.some((prompt) => prompt.includes("[u:c1.xhtml#1]"))).toBe(false);
  });

  // Production break: a persisted zero-change code index is invisible and the model is paid again.
  it("reuses a durable zero-change code index on a fresh actor", async () => {
    const store = new FakeStore([unit(1)]);
    await store.putCandidateReport("k1", {
      candidates: [], open: [], discarded: 0, abstained: false,
    });
    await store.commitCodeIndex({ marked: [], settled: [], freed: [], abstained: 0, sourceHash: codeIndexKey("k1") });
    const backend = scriptedBackend();

    await runProject({
      store,
      backend,
      config: config({ autoAcceptTerms: true, autoAcceptExclusions: true }),
      emit: collect().emit,
      signal: new AbortController().signal,
    });

    expect(backend.prompts).toHaveLength(1);
    expect(backend.prompts[0]).toContain("UNITS 1");
  });

  // Production break: indexing writes a shared-key checkpoint that a fresh store cannot find.
  it("persists a cold code index under the key a fresh store looks up", async () => {
    const db = database();
    insertProject(db);
    db.prepare("INSERT INTO project_document (id, project_id, zip_path, spine_order) VALUES ('d1','p1','c1.xhtml',1)").run();
    db.prepare(`
      INSERT INTO unit (id, project_id, document_id, ordinal, unit_id, kind,
                        range_start, range_end, state, source_text, raw_text)
      VALUES ('u1','p1','d1',1,'c1.xhtml#1','block',0,10,'translate','Sentence 1','Sentence 1')
    `).run();
    db.prepare("INSERT INTO run (id, project_id, phase, started_at) VALUES ('r1','p1','run','2026-08-24')").run();
    const firstStore = new SqliteProjectStore(db, "p1", "r1");
    const firstBackend = scriptedBackend();

    await runProject({
      store: firstStore,
      backend: firstBackend,
      config: config({ autoAcceptTerms: true, autoAcceptExclusions: true }),
      emit: collect().emit,
      signal: new AbortController().signal,
    });

    expect(firstBackend.prompts.some((prompt) => prompt.includes("#CODEINDEX"))).toBe(true);

    db.prepare("INSERT INTO run (id, project_id, phase, started_at) VALUES ('r2','p1','run','2026-08-24')").run();
    const secondStore = new SqliteProjectStore(db, "p1", "r2");
    const secondBackend = scriptedBackend();

    await runProject({
      store: secondStore,
      backend: secondBackend,
      config: config({ autoAcceptTerms: true, autoAcceptExclusions: true }),
      emit: collect().emit,
      signal: new AbortController().signal,
    });

    expect(secondBackend.prompts.some((prompt) => prompt.includes("#CODEINDEX"))).toBe(false);
  });

  // Production break: the code-index, the longest phase of a run, ignored the
  // run-wide concurrency and fell back to a private default of two.
  it("sends the code-index out as wide as the run's concurrency", async () => {
    // Sixty-one units, sixty per batch: two batches, so width is observable.
    // Width only is, while an answer is still out — a call that never comes
    // back holds the window open, and the second batch crosses it exactly
    // when the setting did not reach the phase.
    const store = new FakeStore(Array.from({ length: 61 }, (_, at) => unit(at + 1)));
    const releases: Array<() => void> = [];
    let codeIndexCalls = 0;
    const backend: LlmBackend = {
      call: (input) => {
        if (!input.prompt.includes("#CODEINDEX")) {
          return Promise.resolve({
            text: input.prompt.includes("VERDICTS") ? "VERDICTS 0\nEND" : "TERMS 0\nEND",
            tokensIn: 1, tokensOut: 1, reasoningTokens: 0, finishReason: "stop",
          });
        }
        codeIndexCalls++;
        const header = /#CODEINDEX v1 batch=(\d+\/\d+) count=(\d+)/.exec(input.prompt)!;
        const verdicts = Array.from(
          { length: Number(header[2]) }, (_, at) => `[${at + 1}] translate`,
        );
        return new Promise((resolve) => {
          releases.push(() => resolve({
            text: `#CODEVERDICT v1 batch=${header[1]} count=${header[2]}\n${verdicts.join("\n")}\n@end`,
            tokensIn: 1, tokensOut: 1, reasoningTokens: 0, finishReason: "stop",
          }));
        });
      },
    };
    const { seen, emit } = collect();

    const run = runProject({
      store,
      backend,
      config: config({ autoAcceptTerms: true, concurrency: 1 }),
      emit,
      signal: new AbortController().signal,
    });

    // Width one: while the first batch is out, the second is not. The private
    // default of two would have sent both before any answer came back.
    await vi.waitFor(() => expect(codeIndexCalls).toBe(1));
    expect(codeIndexCalls).toBe(1);

    releases.splice(0).forEach((release) => release());
    await vi.waitFor(() => expect(codeIndexCalls).toBe(2));
    releases.splice(0).forEach((release) => release());

    await run;
    expect(seen).toContainEqual({ type: "gate", gate: "code" });
  });

  // Production break: malformed code verdict batches are checkpointed without a degradation declaration.
  it("records code-index abstention so composition becomes incomplete", async () => {
    const db = database();
    insertProject(db);
    db.prepare("INSERT INTO project_document (id, project_id, zip_path, spine_order) VALUES ('d1','p1','c1.xhtml',1)").run();
    db.prepare(`
      INSERT INTO unit (id, project_id, document_id, ordinal, unit_id, kind,
                        range_start, range_end, state, source_text, raw_text)
      VALUES ('u1','p1','d1',1,'c1.xhtml#1','block',0,10,'translate','Sentence 1','Sentence 1')
    `).run();
    db.prepare("INSERT INTO run (id, project_id, phase, started_at) VALUES ('r1','p1','run','2026-08-24')").run();
    const store = new SqliteProjectStore(db, "p1", "r1");
    const backend = new FakeBackend((call) => {
      if (call.prompt.includes("VERDICTS")) {
        return { text: "VERDICTS 0\nEND", tokensIn: 1, tokensOut: 1, reasoningTokens: 0, finishReason: "stop" };
      }
      if (call.prompt.includes("TERMS")) {
        return { text: "TERMS 0\nEND", tokensIn: 1, tokensOut: 1, reasoningTokens: 0, finishReason: "stop" };
      }
      if (call.prompt.includes("#CODEINDEX")) {
        return { text: "malformed", tokensIn: 1, tokensOut: 1, reasoningTokens: 0, finishReason: "stop" };
      }
      return {
        text: "UNITS 1\n[u:c1.xhtml#1]\nFrase 1\nEND",
        tokensIn: 1,
        tokensOut: 1,
        reasoningTokens: 0,
        finishReason: "stop",
      };
    });

    await runProject({
      store,
      backend,
      config: config({ autoAcceptTerms: true, autoAcceptExclusions: true }),
      emit: collect().emit,
      signal: new AbortController().signal,
    });
    db.prepare("UPDATE project SET state = 'composing', machine_snapshot = NULL WHERE id = 'p1'").run();
    const host = makeMachineHost(db, "p1", { hasLanguage: true });
    expect(host.send({ type: "COMPOSED" })).toBe(true);

    expect((db.prepare("SELECT state FROM project WHERE id='p1'").get() as { state: string }).state)
      .toBe("incomplete");
    expect((db.prepare(`
      SELECT count(*) AS total FROM run_event
       WHERE run_id='r1' AND code='code-index-abstained' AND severity='degradation'
    `).get() as { total: number }).total).toBe(1);
  });

  // Production break: resume discards the persisted waiting-code snapshot and re-spends on completed phases.
  it("resumes from a persisted gate without rerunning a completed phase", async () => {
    const actor = createProjectActor({
      hasLanguage: true,
      autoAcceptTerms: true,
      autoAcceptExclusions: false,
    }).start();
    actor.send({ type: "START" });
    actor.send({ type: "TERMS_READY" });
    actor.send({ type: "CODE_INDEXED" });
    const backend = scriptedBackend();
    const { seen, emit } = collect();

    await runProject({
      store: new FakeStore([unit(1)]),
      backend,
      config: config({ autoAcceptTerms: true }),
      machineSnapshot: actor.getPersistedSnapshot(),
      emit,
      signal: new AbortController().signal,
    });

    expect(seen).toContainEqual({ type: "gate", gate: "code" });
    expect(backend.prompts).toEqual([]);
  });

  // Production break: fallback is stored but its degradation event or summary count is dropped.
  it("declares a fallback as a degradation and returns an incomplete summary", async () => {
    const store = new FakeStore([unit(1)]);
    const backend = new FakeBackend((call) => {
      if (call.prompt.includes("VERDICTS")) {
        return { text: "VERDICTS 0\nEND", tokensIn: 1, tokensOut: 1, reasoningTokens: 0, finishReason: "stop" };
      }
      if (call.prompt.includes("TERMS")) {
        return { text: "TERMS 0\nEND", tokensIn: 1, tokensOut: 1, reasoningTokens: 0, finishReason: "stop" };
      }
      if (call.prompt.includes("#CODEINDEX")) {
        return {
          text: "#CODEVERDICT v1 batch=1/1 count=1\n[1] translate\n@end",
          tokensIn: 1,
          tokensOut: 1,
          reasoningTokens: 0,
          finishReason: "stop",
        };
      }
      return {
        text: "UNITS 1\n[u:c1.xhtml#1]\n\nEND",
        tokensIn: 1,
        tokensOut: 1,
        reasoningTokens: 0,
        finishReason: "stop",
      };
    });

    const summary = await runProject({
      store,
      backend,
      config: config({ autoAcceptTerms: true, autoAcceptExclusions: true }),
      emit: collect().emit,
      signal: new AbortController().signal,
    });

    expect(summary.units.fellBack).toBe(1);
    expect(store.events).toContainEqual(expect.objectContaining({
      code: "unit-fell-back",
      severity: "degradation",
    }));
  });

  // Production break: Task 8's runner adapter bypasses orchestration or loses its engine-owned signal/store.
  it("exposes an EngineRunner factory over the Task 5 seam", async () => {
    const store = new FakeStore([unit(1)]);
    const seen: EngineMessage[] = [];
    const signal = new AbortController().signal;
    const runner = makeEngineRunner({ backend: scriptedBackend() });

    await runner({
      projectId: "p1", runId: "r1", workspaceRoot: "/w", config: config(), backendSpec: { kind: "fake" },
      store, signal, emit: (message) => seen.push(message),
    });

    expect(seen).toContainEqual({ type: "gate", gate: "terms" });
    expect((await store.translations("k1")).size).toBe(0);
  });

  /**
   * The failure this test exists for: a run that stops at the terms gate has
   * already paid for the sampling, and used to record zero.
   */
  it("reports what it spent even when it stops at a gate", async () => {
    const store = new FakeStore(repeating());
    const { seen, emit } = collect();

    const summary = await runProject({
      store,
      backend: scriptedBackend(),
      config: config(),
      emit,
      signal: new AbortController().signal,
    });

    const usage = seen.filter((message) => message.type === "usage");
    expect(usage.length).toBeGreaterThan(0);
    // `scriptedBackend` answers the sampling with tokensIn: 10, and the run
    // stops at the terms gate right after. Before the counter existed this
    // summary said zero — a book's worth of sampling, recorded as free.
    expect(summary.tokensIn).toBe(10);
    expect(summary.tokensIn).toBe(usage[usage.length - 1]!.tokensIn);
  });
});

describe("the reconciliation pass", () => {
  it("retranslates only the units that contradict the settled registry", async () => {
    const store = fakeStore();
    await store.putTranslation({
      unitId: "c1.xhtml#1", text: "La Terra è verde.",
      cacheKey: "k1", attempts: 1, outcome: "translated",
    });
    await store.putTranslation({
      unitId: "c1.xhtml#2", text: "Ritorno alla Contea.",
      cacheKey: "k1", attempts: 1, outcome: "translated",
    });
    await store.putObserved("k1", {
      source: "Shire", target: "Contea", unitId: "c1.xhtml#2", occurrences: 2,
    });

    const redone = await reconcile({
      store, cacheKey: "k1",
      units: [unit(1, "The Shire is green."), unit(2, "Back to the Shire.")],
      retranslate: async (ids) => ids,
    });

    expect(redone).toEqual(["c1.xhtml#1"]);
  });

  it("does nothing when the book already agrees", async () => {
    const store = fakeStore();
    await store.putTranslation({
      unitId: "c1.xhtml#1", text: "La Contea è verde.",
      cacheKey: "k1", attempts: 1, outcome: "translated",
    });
    await store.putObserved("k1", {
      source: "Shire", target: "Contea", unitId: "c1.xhtml#1", occurrences: 2,
    });

    expect(await reconcile({
      store, cacheKey: "k1", units: [unit(1, "The Shire is green.")],
      retranslate: async (ids) => ids,
    })).toEqual([]);
  });

  it("carries the consistency count taken before it cures the book", async () => {
    const store = fakeStore();
    await store.putTranslation({
      unitId: "c1.xhtml#1", text: "La Terra è verde.",
      cacheKey: "k1", attempts: 1, outcome: "translated",
    });
    await store.putTranslation({
      unitId: "c1.xhtml#2", text: "Ritorno alla Contea.",
      cacheKey: "k1", attempts: 1, outcome: "translated",
    });
    await store.putObserved("k1", {
      source: "Shire", target: "Contea", unitId: "c1.xhtml#2", occurrences: 2,
    });

    await reconcile({
      store, cacheKey: "k1",
      units: [unit(1, "The Shire is green."), unit(2, "Back to the Shire.")],
      // The cure rewrites the very table the count is taken from: what the
      // event carries has to be the disease, not the book after the pass.
      retranslate: async (ids) => {
        for (const unitId of ids) {
          await store.putTranslation({
            unitId, text: "La Contea è verde.",
            cacheKey: "k1", attempts: 2, outcome: "translated",
          });
        }
        return ids;
      },
    });

    // Two units carry the term, one of them agreed: that was the size of the
    // problem, and after the retranslation above the live table says two of
    // two — which is exactly the number the report must not read.
    const event = store.events.find((one) => one.code === "reconciling");
    expect(event?.payload).toMatchObject({
      units: 1, terms: ["Shire"], consistency: { checked: 2, agreed: 1 },
    });
  });

  // Production break: the phase was emitted but its retranslation never
  // deleted what it contradicted, so the engine found every unit already held
  // and the pass reconciled nothing while claiming to run.
  it("walks inside the run, and asks again for the unit the registry contradicts", async () => {
    const store = new FakeStore([unit(1)]);
    // A rendering settled before this unit was asked, which is the ordinary
    // case the phase exists for: the chunk that happened to run first.
    await store.putObserved("k1", {
      source: "Sentence", target: "Pegno", unitId: "c1.xhtml#1", occurrences: 2,
    });
    const backend = scriptedBackend();
    const { seen, emit } = collect();

    await runProject({
      store,
      backend,
      config: config({ autoAcceptTerms: true, autoAcceptExclusions: true }),
      emit,
      signal: new AbortController().signal,
    });

    expect(seen).toContainEqual({ type: "phase", phase: "reconcile" });
    expect(backend.prompts.filter((prompt) => prompt.includes("[u:c1.xhtml#1]")))
      .toHaveLength(2);
  });

  /**
   * A revision was accepted for a number of units, and this pass already ran
   * when the book was first translated. Walking it again would retranslate
   * whatever still disagrees — and with it the very units just revised, since
   * the registry remembers the rendering the reader has now overruled.
   */
  it("retranslates nothing of its own while a finished book is being revised", async () => {
    const store = new FakeStore([unit(1)]);
    await store.putObserved("k1", {
      source: "Sentence", target: "Pegno", unitId: "c1.xhtml#1", occurrences: 2,
    });
    const backend = scriptedBackend();
    const { seen, emit } = collect();

    await runProject({
      store,
      backend,
      config: config({ autoAcceptTerms: true, autoAcceptExclusions: true, onlyMissing: true }),
      emit,
      signal: new AbortController().signal,
    });

    expect(seen).toContainEqual({ type: "phase", phase: "reconcile" });
    expect(backend.prompts.filter((prompt) => prompt.includes("[u:c1.xhtml#1]")))
      .toHaveLength(1);
  });
});

/**
 * Production break: a novel whose names agreed gave one rifle a `mirino` in
 * twelve paragraphs and a `cannocchiale` in eight, because no chunk had any
 * reason to say it had chosen a word.
 */
describe("the common nouns of a finished translation", () => {
  const COMPANY: Array<[string, string]> = [
    ["dog", "cane"], ["river", "fiume"], ["hill", "collina"], ["boat", "barca"], ["door", "porta"],
    ["stone", "pietra"], ["horse", "cavallo"], ["field", "campo"], ["tree", "albero"], ["bridge", "ponte"],
  ];
  const ITALIAN = new Map(COMPANY);

  /** Forty paragraphs without the noun, then ten with it. */
  const book = (): TranslationUnit[] => [
    ...COMPANY.flatMap(([noun], at) => [1, 2, 3, 4].map((far) =>
      `The ${noun} was near the ${COMPANY[(at + far) % COMPANY.length]![0]}.`)),
    ...COMPANY.map(([noun]) => `He saw the scope by the ${noun}.`),
  ].map((source, at) => unit(at + 1, source));

  const near = /^The (\w+) was near the (\w+)\.$/;
  const saw = /^He saw the scope by the (\w+)\.$/;

  /** Calls it `mirino` six times and `cannocchiale` four, unless the request says which. */
  function translating(over: { split?: string; redo?: (source: string) => string | undefined } = {}): FakeBackend {
    const said = (text: string): LlmResult =>
      ({ text, tokensIn: 10, tokensOut: 5, reasoningTokens: 0, finishReason: "stop" });
    return new FakeBackend((call) => {
      if (call.prompt.includes("SPLITS <count>")) return said(over.split ?? "SPLITS 1\n[scope] one=mirino\nEND");
      if (!call.prompt.includes("[u:")) return scriptedReply(call);

      const told = call.prompt.includes('scope: rendered as "mirino"');
      const asked = call.prompt.slice(call.prompt.lastIndexOf("UNITS "));
      const units = [...asked.matchAll(/\[u:([^\]]+)\]\n(.+)/g)].map(([, id, source]) => {
        const beside = near.exec(source!);
        if (beside !== null) {
          return `[u:${id}]\nIl ${ITALIAN.get(beside[1]!)} era vicino al ${ITALIAN.get(beside[2]!)}.`;
        }
        const by = saw.exec(source!)![1]!;
        const again = told ? over.redo?.(source!) : undefined;
        const at = COMPANY.findIndex(([noun]) => noun === by);
        return `[u:${id}]\n${again ?? `Vide il ${told || at < 6 ? "mirino" : "cannocchiale"} presso il ${ITALIAN.get(by)}.`}`;
      });
      return said([`UNITS ${units.length}`, ...units, "END"].join("\n"));
    });
  }

  const run = async (backend: FakeBackend, over: Partial<RunConfig> = {}) => {
    const store = new FakeStore(book());
    const logged: LogRecord[] = [];
    await runProject({
      store, backend, emit: () => {}, signal: new AbortController().signal,
      log: { record: (record) => logged.push(record) },
      sleep: async () => {},
      config: config({ autoAcceptTerms: true, autoAcceptExclusions: true, ...over }),
    });
    const texts = [...(await store.translations("k1")).values()].map((held) => held.text);
    return {
      store, logged,
      with: (word: string) => texts.filter((text) => text.includes(word)).length,
      asked: backend.prompts.filter((prompt) => prompt.includes("SPLITS <count>")).length,
    };
  };

  it("are given one rendering, and only the paragraphs with the other are redone", async () => {
    const backend = translating();
    const done = await run(backend);

    expect(done.with("cannocchiale")).toBe(0);
    expect(done.with("mirino")).toBe(10);
    const redone = backend.prompts.filter((prompt) => prompt.includes('scope: rendered as "mirino"'));
    const ids = redone.flatMap((prompt) => [...prompt.slice(prompt.lastIndexOf("UNITS ")).matchAll(/\[u:c1\.xhtml#(\d+)\]/g)]
      .map((match) => Number(match[1])));
    expect(ids.sort((a, b) => a - b)).toEqual([47, 48, 49, 50]);
    expect(await done.store.observed("k1")).toEqual([
      { source: "scope", target: "mirino", unitId: "c1.xhtml#41", occurrences: 10, noun: true },
    ]);
    expect(done.store.events).toContainEqual({
      code: "nouns-settled", severity: "info",
      payload: { units: 4, terms: [{ source: "scope", target: "mirino", units: 4 }] },
    });
  });

  it("are left alone when the word means different things", async () => {
    const done = await run(translating({ split: "SPLITS 1\n[scope] differ\nEND" }));
    expect(done.asked).toBe(1);
    expect(done.with("cannocchiale")).toBe(4);
    expect(done.store.events.map((event) => event.code)).not.toContain("nouns-settled");
  });

  it("are not asked about in a book that is only being completed", async () => {
    const done = await run(translating(), { onlyMissing: true });
    expect(done.asked).toBe(0);
  });

  /** What was agreed to is the price of a book, not of a book and half of it again. */
  it("are left as they are when putting them right would redo too much of the book", async () => {
    const done = await run(translating({ split: "SPLITS 1\n[scope] one=cannocchiale\nEND" }));
    expect(done.with("mirino")).toBe(6);
    expect(done.logged).toContainEqual(expect.objectContaining({ code: "nouns-left" }));
  });

  /** A paragraph that was translated must not go back to the original over one word. */
  it("keep the translation they had when the new one never comes", async () => {
    const done = await run(translating({ redo: () => "" }));
    expect(done.with("cannocchiale")).toBe(4);
    expect([...(await done.store.translations("k1")).values()].filter((held) => held.outcome === "fell-back")).toEqual([]);
  });

  /** A pause in the middle of that round is not a reason for a second one. */
  it("are asked about once, however many times the book is resumed", async () => {
    const answering = translating();
    let down = true;
    const backend = translating();
    backend.call = async (call) => {
      if (down && call.prompt.includes('scope: rendered as "mirino"')) {
        throw new BabelError("no key", { code: "X", fault: "config" });
      }
      return answering.call(call);
    };
    const store = new FakeStore(book());
    const go = () => runProject({
      store, backend, emit: () => {}, signal: new AbortController().signal, sleep: async () => {},
      config: config({ autoAcceptTerms: true, autoAcceptExclusions: true }),
    });

    await expect(go()).rejects.toMatchObject({ fault: "config" });
    expect((await store.translations("k1")).size).toBe(46);
    down = false;
    await go();

    const texts = [...(await store.translations("k1")).values()].map((held) => held.text);
    expect(texts.filter((text) => text.includes("mirino"))).toHaveLength(10);
    expect(answering.prompts.filter((prompt) => prompt.includes("SPLITS <count>"))).toHaveLength(1);
  });

  it("are asked about once even when something else is still divided", async () => {
    const store = new FakeStore(book());
    await store.putObserved("k1", {
      source: "yoke", target: "barra", unitId: "c1.xhtml#1", occurrences: 3, noun: true,
    });
    const backend = translating();
    await runProject({
      store, backend, emit: () => {}, signal: new AbortController().signal, sleep: async () => {},
      config: config({ autoAcceptTerms: true, autoAcceptExclusions: true }),
    });
    expect(backend.prompts.filter((prompt) => prompt.includes("SPLITS <count>"))).toHaveLength(0);
  });

  /** The words are the last thing asked, on a book already paid for. */
  it.each([
    ["input", true], ["refused", true], ["config", false],
  ] as const)("when the question ends in a %s fault, finishing the book: %s", async (fault, finishes) => {
    const answering = translating();
    const backend = new FakeBackend(() => { throw new Error("replaced below"); });
    backend.call = async (call) => {
      if (call.prompt.includes("SPLITS <count>")) throw new BabelError("no", { code: "X", fault });
      return answering.call(call);
    };

    if (!finishes) {
      await expect(run(backend)).rejects.toThrow("no");
      return;
    }
    const done = await run(backend);
    expect(done.with("cannocchiale")).toBe(4);
    expect(done.logged).toContainEqual(expect.objectContaining({ code: "nouns-open" }));
  });
});

describe("a run whose provider stumbles", () => {
  /**
   * Mounted once, around the backend every phase shares — the same argument that
   * put `countingBackend` there. A retry wired into the translation alone would
   * leave `candidates` and `code-index` dying on the first 429, and those are
   * the two phases that run before a single line is translated.
   */
  it("retries in every phase, not only in the translation", async () => {
    const logged: LogRecord[] = [];
    let calls = 0;
    const backend: LlmBackend = {
      call: async () => {
        calls++;
        if (calls === 1) {
          throw new BabelError("gone", { code: "PROVIDER_UNREACHABLE", fault: "transient" });
        }
        return {
          text: "", tokensIn: 1, tokensOut: 1, reasoningTokens: 0, finishReason: "stop",
        };
      },
    };

    await runProject({
      store: new FakeStore(repeating()),
      backend,
      config: config(),
      emit: () => {},
      signal: new AbortController().signal,
      log: { record: (entry) => logged.push(entry) },
      sleep: async () => {},
    });

    expect(logged.filter((entry) => entry.code === "provider-retry")).toHaveLength(1);
  });
});

describe("persisted project machine", () => {
  // Production break: an accepted event updates only the denormalized state, or only the XState snapshot.
  it("persists every accepted transition as one matching state/snapshot pair", () => {
    const db = database();
    insertProject(db);
    const host = makeMachineHost(db, "p1", {
      hasLanguage: true,
      autoAcceptTerms: false,
      autoAcceptExclusions: false,
    });

    expect(host.send({ type: "START" })).toBe(true);
    expect(host.send({ type: "TERMS_READY" })).toBe(true);

    const row = db.prepare(
      "SELECT state, machine_snapshot FROM project WHERE id='p1'",
    ).get() as { state: string; machine_snapshot: string };
    const snapshot = JSON.parse(row.machine_snapshot) as { value: string };
    expect(row.state).toBe("waiting-terms");
    expect(snapshot.value).toBe("waiting-terms");
    expect(statesOf(db, "p1").filter((state) => state.kind === "project").map((state) => state.name))
      .toEqual(["running", "waiting-terms"]);
  });

  // Production break: a refused event overwrites the last lawful persisted snapshot.
  it("does not persist an event the machine refuses", () => {
    const db = database();
    insertProject(db);
    const host = makeMachineHost(db, "p1", { hasLanguage: true });
    expect(host.send({ type: "START" })).toBe(true);
    const before = db.prepare(
      "SELECT state, machine_snapshot FROM project WHERE id='p1'",
    ).get() as { state: string; machine_snapshot: string };

    expect(host.send({ type: "RESUME" })).toBe(false);

    const after = db.prepare(
      "SELECT state, machine_snapshot FROM project WHERE id='p1'",
    ).get() as { state: string; machine_snapshot: string };
    expect(after).toEqual(before);
  });

  it("does not invent another project state when only machine context changes", () => {
    const db = database();
    insertProject(db);
    const host = makeMachineHost(db, "p1", {
      hasLanguage: true, autoAcceptTerms: true, autoAcceptExclusions: true,
    });

    expect(host.send({ type: "START" })).toBe(true);
    expect(host.send({ type: "TERMS_READY" })).toBe(true);

    expect(host.state).toBe("running");
    expect(statesOf(db, "p1").filter((state) => state.kind === "project").map((state) => state.name))
      .toEqual(["running"]);
  });

  // Production break: rehydration treats the denormalized library index as truth over the stored XState snapshot.
  it("rehydrates from the machine snapshot when the denormalized state is stale", () => {
    const db = database();
    insertProject(db);
    const first = makeMachineHost(db, "p1", { hasLanguage: true });
    expect(first.send({ type: "START" })).toBe(true);
    db.prepare("UPDATE project SET state = 'paused' WHERE id = 'p1'").run();

    const restored = makeMachineHost(db, "p1");

    expect(restored.state).toBe("running");
  });

  // Production break: completion considers only the translation summary and ignores persisted run degradations.
  it("ends incomplete when this project's run events contain a degradation", () => {
    const db = database();
    insertProject(db, "composing");
    db.prepare(
      "INSERT INTO run (id, project_id, phase, started_at) VALUES ('r1','p1','compose','2026-08-24')",
    ).run();
    db.prepare(`
      INSERT INTO run_event (id, run_id, at, code, severity, payload_json)
      VALUES ('e1','r1','2026-08-24','document-skipped','degradation','{}')
    `).run();
    const host = makeMachineHost(db, "p1", { hasLanguage: true });

    expect(host.send({ type: "COMPOSED" })).toBe(true);

    const row = db.prepare("SELECT state FROM project WHERE id='p1'").get() as { state: string };
    expect(row.state).toBe("incomplete");
  });
});

describe("what the machine allows", () => {
  it("offers exactly the events the machine would accept, in each state", () => {
    const db = database();
    insertProject(db);

    // Asked of the machine, not re-derived from the state name: a condition
    // rewritten in a template diverges the day the machine changes, and
    // nothing fails until a user presses the button.
    expect(makeMachineHost(db, "p1", { hasLanguage: true }).allows).toContain("START");

    db.prepare("UPDATE project SET state = 'paused', machine_snapshot = NULL WHERE id = 'p1'").run();
    const paused = makeMachineHost(db, "p1", { hasLanguage: true }).allows;
    expect(paused).toContain("RESUME");
    expect(paused).not.toContain("PAUSE");
  });

  it("never offers an event the machine refuses, and never hides one it accepts", () => {
    // A fresh database per event: `send` persists, so reusing one would only
    // ever check the events up to the first accepted one.
    for (const state of ["ready", "running", "paused", "waiting-terms", "waiting-code"]) {
      for (const type of USER_EVENTS) {
        const db = database();
        insertProject(db, state);
        const offered = makeMachineHost(db, "p1", { hasLanguage: true }).allows.includes(type);
        const accepted = makeMachineHost(db, "p1", { hasLanguage: true }).send({ type } as never);

        // The two have to agree, or the interface promises something the
        // machine will silently drop — a button that does nothing.
        expect({ state, type, offered }).toEqual({ state, type, offered: accepted });
      }
    }
  });

  it("offers nothing that reports work nobody did", () => {
    const db = database();
    insertProject(db);

    expect(USER_EVENTS as readonly string[]).not.toContain("TRANSLATED");
    expect(USER_EVENTS as readonly string[]).not.toContain("COMPOSED");
    expect(USER_EVENTS as readonly string[]).not.toContain("FAIL");
  });
});

describe("restoreRunningProjects", () => {
  // Production break: startup recreates/resumes work instead of durably pausing it without model calls.
  it("moves running projects to paused and updates their persisted snapshots", () => {
    const db = database();
    insertProject(db, "running");
    enterState(db, { projectId: "p1", kind: "phase", name: "translate" });

    expect(restoreRunningProjects(db)).toEqual(["p1"]);

    const row = db.prepare(
      "SELECT state, machine_snapshot FROM project WHERE id='p1'",
    ).get() as { state: string; machine_snapshot: string };
    expect(row.state).toBe("paused");
    expect((JSON.parse(row.machine_snapshot) as { value: string }).value).toBe("paused");
    expect(statesOf(db, "p1").find((state) => state.kind === "phase" && state.name === "translate"))
      .toMatchObject({ outcome: "paused", leftAt: expect.any(String) });
    expect(statesOf(db, "p1").filter((state) => state.kind === "project").at(-1))
      .toMatchObject({ name: "paused" });
  });

  // Production break: recovery filters on a stale paused column and misses an authoritative running snapshot.
  it("pauses a snapshot-running project even when its denormalized state is stale", () => {
    const db = database();
    insertProject(db);
    const host = makeMachineHost(db, "p1", { hasLanguage: true });
    expect(host.send({ type: "START" })).toBe(true);
    db.prepare("UPDATE project SET state = 'paused' WHERE id='p1'").run();

    expect(restoreRunningProjects(db)).toEqual(["p1"]);

    const row = db.prepare("SELECT state, machine_snapshot FROM project WHERE id='p1'").get() as {
      state: string; machine_snapshot: string;
    };
    expect(row.state).toBe("paused");
    expect((JSON.parse(row.machine_snapshot) as { value: string }).value).toBe("paused");
  });
});
