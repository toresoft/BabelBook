import type { DatabaseSync } from "node:sqlite";
import type { LlmBackend } from "../../core/ports.ts";
import { fakeBackend } from "../engine/fake.ts";
import { SqliteProjectStore } from "../main/db/store.ts";
import { configureEngineHost } from "../main/run/engine-host.ts";
import { makeEngineRunner } from "../main/run/orchestrator.ts";
import type { EngineCommand, EngineMessage, MessagePortLike } from "../shared/run.ts";

/**
 * The engine, in this process and otherwise real.
 *
 * The runtime forks it and speaks to it down a port; here the port is a pair
 * of functions and what answers is the production runner over the production
 * store, so what these tests read in the EPUB was put there by the same path
 * that puts it there for a reader.
 */
export function engineInProcess(db: DatabaseSync, backend: LlmBackend) {
  let receive: ((event: { data: unknown }) => void) | undefined;
  let abort = new AbortController();
  const started: Array<Extract<EngineCommand, { type: "start" }>> = [];
  const asked: string[] = [];
  /** When true the engine takes the order and never works: a run held in flight. */
  let held = false;

  const emit = (message: EngineMessage): void => receive?.({ data: message });
  const counting: LlmBackend = {
    call: async (input) => {
      asked.push(...[...input.prompt.matchAll(/^\[u:([^\]]+)\]/gm)].map((found) => found[1]!));
      return backend.call(input);
    },
  };

  const port1: MessagePortLike = {
    postMessage: (message) => {
      const command = message as EngineCommand;
      if (command.type === "pause") abort.abort();
      if (command.type !== "start") return;
      started.push(command);
      if (held) return;
      abort = new AbortController();
      void makeEngineRunner({ backend: counting })({
        projectId: command.projectId,
        runId: command.runId,
        workspaceRoot: command.workspaceRoot,
        config: command.config,
        backendSpec: command.backend,
        machineSnapshot: command.machineSnapshot,
        store: new SqliteProjectStore(db, command.projectId, command.runId),
        emit,
        signal: abort.signal,
      });
    },
    on: (_event, listener) => { receive = listener; },
    start: () => {},
    close: () => {},
  };
  const restore = configureEngineHost({
    enginePath: "engine-in-process",
    fork: () => ({ postMessage: () => {}, kill: () => true, on: () => {}, off: () => {} }),
    makeChannel: () => ({ port1, port2: { postMessage: () => {}, on: () => {} } }),
  });
  return { started, asked, restore, hold: (on: boolean) => { held = on; } };
}

/** Obeys the terminology it is given, which is all these tests need of a model. */
export const obedient = (): LlmBackend => {
  const inner = fakeBackend();
  return {
    call: async (input) => {
      const answer = await inner.call(input);
      const told = `${input.system ?? ""}\n${input.prompt}`.includes("torrente");
      return { ...answer, text: told ? answer.text.replaceAll("creek", "torrente") : answer.text };
    },
  };
};
