import { describe, expect, it } from "vitest";
import { loadMigrations, migrate, openDatabase } from "../main/db/open.ts";
import { reasoningOf } from "../main/projects/reasoning.ts";

function withProject(level: string, capabilities: unknown | null) {
  const db = openDatabase(":memory:");
  migrate(db, loadMigrations("app/main/db/migrations"));
  db.prepare("INSERT INTO provider (id, name, route) VALUES ('pv', 'Acme', 'acme')").run();
  db.prepare(`
    INSERT INTO provider_model (id, provider_id, model_id, capabilities)
    VALUES ('pm', 'pv', 'm1', ?)
  `).run(capabilities === null ? null : JSON.stringify(capabilities));
  db.prepare(`
    INSERT INTO project (id, filename, title, workspace_path, source_sha256, created_at,
                         target_language, state, provider_id, model_id, reasoning_level)
    VALUES ('p1', 'a.epub', 'A Book', '/w/p1', 'sha', '2026-09-09T00:00:00.000Z',
            'it', 'ready', 'pv', 'm1', ?)
  `).run(level);
  return db;
}

const thinks = { toolCall: true, reasoning: true, structuredOutput: true, attachment: false };
const dumb = { toolCall: true, reasoning: false, structuredOutput: true, attachment: false };

describe("the reasoning a project actually runs under", () => {
  it("is the level the project chose", () => {
    expect(reasoningOf(withProject("high", thinks), "p1")).toBe("high");
    expect(reasoningOf(withProject("max", thinks), "p1")).toBe("max");
  });

  /**
   * The level now outlives the model it was chosen for, so a project can end
   * up asking a model that does not think to think hard. Sending that word
   * nowhere while recording it in the cache key would give two identical
   * projects two different names for the same work.
   */
  it("is off when the model does not say it can reason", () => {
    expect(reasoningOf(withProject("max", dumb), "p1")).toBe("off");
  });

  /** An unknown is not a yes: a model that declares nothing declares no. */
  it("is off when the model declares no capabilities at all", () => {
    expect(reasoningOf(withProject("high", null), "p1")).toBe("off");
  });

  it("is off when the capabilities cannot be read", () => {
    const db = withProject("high", null);
    db.prepare("UPDATE provider_model SET capabilities = 'not json'").run();
    expect(reasoningOf(db, "p1")).toBe("off");
  });

  /** Resolved on the way out, never on the way in: the choice survives. */
  it("comes back when the project returns to a model that thinks", () => {
    const db = withProject("high", dumb);
    expect(reasoningOf(db, "p1")).toBe("off");
    db.prepare("UPDATE provider_model SET capabilities = ?")
      .run(JSON.stringify(thinks));
    expect(reasoningOf(db, "p1")).toBe("high");
  });

  it("is off for a project with no model, and for one that is not there", () => {
    const db = withProject("high", thinks);
    db.prepare("UPDATE project SET provider_id = NULL, model_id = NULL").run();
    expect(reasoningOf(db, "p1")).toBe("off");
    expect(reasoningOf(db, "nobody")).toBe("off");
  });
});
