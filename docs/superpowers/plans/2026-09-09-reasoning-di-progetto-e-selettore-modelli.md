# Il ragionamento è del libro, e i modelli si cercano — piano di implementazione

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Il livello di ragionamento diventa una proprietà del progetto invece che del modello, e i modelli si scelgono da un elenco filtrabile e ordinato per nome.

**Architecture:** Il livello si sposta da `provider_model.reasoning_level` a `project.reasoning_level` in due migrazioni successive, così che ogni commit lasci l'albero verde: la 018 aggiunge e popola la colonna nuova, la 019 toglie quella vecchia solo quando nessuno la legge più. Un modulo nuovo, `app/main/projects/reasoning.ts`, è l'unico posto che risolve il livello effettivo (il livello scritto, ridotto a `off` se il modello non dichiara `capabilities.reasoning`). La traduzione in opzioni SDK resta interamente in `providers/store.ts`. Sul fronte interfaccia, un componente standalone `bb-model-picker` sostituisce i tre `<select>`, filtrando in memoria la lista che `providers.list` già consegna.

**Tech Stack:** Electron + TypeScript, `node:sqlite` (`DatabaseSync`), migrazioni SQL a file numerati, Angular 20 standalone signal-based (`input()`/`output()`/`computed()`, `OnPush`), Transloco per le stringhe, Vitest per entrambi i lati.

**Spec:** `docs/superpowers/specs/2026-09-09-reasoning-di-progetto-e-selettore-modelli-design.md`

## Global Constraints

- **Nessuna dipendenza nuova.** Né npm, né componenti di terze parti.
- **Nessun canale IPC nuovo.** Il livello viaggia dentro `project.update`; `provider.setReasoning` sparisce.
- **Codice e commenti in inglese.** Il documento è in italiano, il sorgente no. I commenti spiegano *perché*, nello stile del repo.
- **Livelli ammessi:** `off`, `low`, `high`, `max` — `REASONING_LEVELS` in `shared/dto.ts`.
- **La colonna nuova è `NOT NULL DEFAULT 'off'`.** La distinzione NULL/`off` non sopravvive (spec §1.2).
- **Nessuna chiave di cache si muove per effetto della migrazione.** È l'invariante che il Task 1 prova per primo.
- **Tipizzazione stretta** su proprietà, argomenti e ritorni.
- **Ogni task finisce con l'albero verde**: `npm test` passa (443 core + 595 node + 193 UI alla partenza).

**Comandi.** `npm` non è nel PATH di default; ogni sessione parte con:

```bash
export PATH="$HOME/.local/share/fnm/node-versions/v24.18.0/installation/bin:$PATH"
```

- Un file di test del main: `npx vitest run app/test/<file>.test.ts` (dalla root)
- Tutta la suite UI: `npm run test:ui -w app` (~2s; `ng test` non filtra per file comodamente)
- Tutto: `npm test`

## Due deviazioni dallo spec, dichiarate

1. **Lo spec §1.1 descrive una migrazione in due mosse; il piano le mette in due file** (018 e 019, Task 1 e Task 7). La ragione è la proprietà «ogni commit è verde»: togliere `provider_model.reasoning_level` nello stesso commit che aggiunge quella di progetto romperebbe `modelsOf`, `writeModels`, `runtime.ts` e `main.ts` tutti insieme, in un unico task troppo grosso per essere recensito. Lo spec prescrive le due mosse, non il numero di file.

2. **Lo spec §1.5 dice che `CreateProjectRequest` accetta il livello; il piano non ce lo mette.** `new-project.ts:129` crea il progetto con `project.create` (che vuole solo l'EPUB) e poi manda ogni scelta con `project.update` — il reasoning incluso. Un campo su `CreateProjectRequest` che nessuno scriverebbe è un campo morto alla nascita. Il default `'off'` della colonna copre il progetto appena creato.

---

## Struttura dei file

**Creati**

| File | Responsabilità |
|---|---|
| `app/main/db/migrations/018-project-reasoning.sql` | Aggiunge e popola `project.reasoning_level` |
| `app/main/db/migrations/019-model-reasoning-gone.sql` | Toglie `provider_model.reasoning_level` |
| `app/main/projects/reasoning.ts` | L'unico posto che risolve il livello effettivo |
| `app/test/project-reasoning.test.ts` | Prove del modulo qui sopra |
| `app/renderer/src/app/core/model-picker.ts` | Il combobox |
| `app/renderer/src/app/core/model-picker.html` | Il suo template |
| `app/renderer/src/app/core/model-picker.css` | Il suo stile |
| `app/renderer/src/app/core/model-picker.spec.ts` | Prove del combobox |

**Modificati**

| File | Cosa cambia |
|---|---|
| `app/shared/dto.ts` | `ProjectDetail`/`UpdateProjectRequest` guadagnano il campo; `ProviderModel` lo perde (Task 7) |
| `app/shared/channels.ts` | Via `provider.setReasoning` (definizione ed elenco) |
| `app/main/run/runtime.ts:443-450` | Legge il livello dal progetto |
| `app/main/main.ts:20-21,380-384` | Idem, dentro `backendSpec` |
| `app/main/ipc.ts:276-313,590-592` | `project.update` scrive il livello; via l'handler `provider.setReasoning` |
| `app/main/projects/detail.ts` | Il livello entra in `ProjectDetail` |
| `app/main/providers/store.ts` | Via `reasoningOf`/`setReasoning`; poi la colonna (Task 7) |
| `app/main/catalog/enrich.ts:27` | Via `reasoningLevel: null` (Task 7) |
| `app/renderer/.../new-project.{ts,html}` | Il controllo del ragionamento + il combobox |
| `app/renderer/.../project/side/project-settings.{ts,html}` | Idem |
| `app/renderer/.../settings/providers.{ts,html}` | Via il ragionamento; il combobox al posto del `<select>` |
| `app/locales/{en,it}.json` | Le stringhe si spostano da `providers.*` a `newProject.*` |

---

## Task 1: La migrazione che dà il livello al progetto

**Files:**
- Create: `app/main/db/migrations/018-project-reasoning.sql`
- Test: `app/test/migrate.test.ts` (in fondo, accanto al caso della 011)

**Interfaces:**
- Consumes: niente
- Produces: la colonna `project.reasoning_level TEXT NOT NULL DEFAULT 'off'`, con valori `'off' | 'low' | 'high' | 'max'`. I task 2 e 4 la leggono e la scrivono.

- [ ] **Step 1: Write the failing test**

In fondo a `app/test/migrate.test.ts`:

```ts
/**
 * The move that must not rename anybody's work: the level a project runs
 * under today is what `reasoningOf` resolves from its model, and NULL there
 * already resolves to "off". Carrying that resolved value onto the project
 * keeps every cache key exactly where it was.
 */
describe("the reasoning level becomes the project's own", () => {
  const seed = (db: ReturnType<typeof openDatabase>, level: string | null) => {
    db.prepare(`
      INSERT INTO provider (id, name, route) VALUES ('pv', 'Acme', 'acme')
    `).run();
    db.prepare(`
      INSERT INTO provider_model (id, provider_id, model_id, reasoning_level)
      VALUES ('pm', 'pv', 'm1', ?)
    `).run(level);
    db.prepare(`
      INSERT INTO project (id, filename, title, workspace_path, source_sha256,
                           created_at, target_language, state, provider_id, model_id)
      VALUES ('p1', 'a.epub', 'A Book', '/w/p1', 'sha', '2026-09-09T00:00:00.000Z',
              'it', 'ready', 'pv', 'm1')
    `).run();
  };

  const upTo = (db: ReturnType<typeof openDatabase>, id: string) =>
    migrate(db, loadMigrations("app/main/db/migrations").filter((m) => m.id < id));

  const levelOf = (db: ReturnType<typeof openDatabase>) =>
    (db.prepare("SELECT reasoning_level AS level FROM project WHERE id = 'p1'")
      .get() as { level: string }).level;

  it("carries a chosen level onto the project that used it", () => {
    const db = openDatabase(":memory:");
    upTo(db, "018-project-reasoning");
    seed(db, "high");
    migrate(db, loadMigrations("app/main/db/migrations"));
    expect(levelOf(db)).toBe("high");
  });

  /** NULL meant "not chosen", which the runtime has always read as off. */
  it("writes off where the model had chosen nothing", () => {
    const db = openDatabase(":memory:");
    upTo(db, "018-project-reasoning");
    seed(db, null);
    migrate(db, loadMigrations("app/main/db/migrations"));
    expect(levelOf(db)).toBe("off");
  });

  /** A project whose provider vanished still has to land on something. */
  it("writes off when no model row answers for the project", () => {
    const db = openDatabase(":memory:");
    upTo(db, "018-project-reasoning");
    db.prepare(`
      INSERT INTO project (id, filename, title, workspace_path, source_sha256,
                           created_at, target_language, state)
      VALUES ('p1', 'a.epub', 'A Book', '/w/p1', 'sha', '2026-09-09T00:00:00.000Z',
              'it', 'ready')
    `).run();
    migrate(db, loadMigrations("app/main/db/migrations"));
    expect(levelOf(db)).toBe("off");
  });

  it("refuses a level that is not one of the four", () => {
    const db = openDatabase(":memory:");
    migrate(db, loadMigrations("app/main/db/migrations"));
    expect(() => db.prepare("UPDATE project SET reasoning_level = 'some'").run()).toThrow();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run app/test/migrate.test.ts`
Expected: FAIL — «no such column: reasoning_level» sulla `SELECT` di `levelOf`.

- [ ] **Step 3: Write the migration**

`app/main/db/migrations/018-project-reasoning.sql`:

```sql
-- The reasoning level stops belonging to a model and starts belonging to a book.
--
-- It lived on `provider_model` since 012, which meant one choice governed every
-- project reaching that model: a technical essay and a novel translated by the
-- same model could not disagree about how hard it should think. And the choice
-- was made in the providers screen, among endpoints and API keys, nowhere near
-- either book.
--
-- The `coalesce` is what keeps this migration invisible to every cache key
-- already computed. `reasoningOf` has always resolved NULL to 'off', so 'off'
-- is the value already digested into the keys of projects whose model chose
-- nothing. Writing it down changes where the fact lives, never what it says.
--
-- The old column is not dropped here: nothing has stopped reading it yet.
-- 019 takes it away once nothing does.
ALTER TABLE project ADD COLUMN reasoning_level TEXT NOT NULL DEFAULT 'off'
  CHECK (reasoning_level IN ('off', 'low', 'high', 'max'));

UPDATE project SET reasoning_level = coalesce((
  SELECT pm.reasoning_level FROM provider_model pm
   WHERE pm.provider_id = project.provider_id AND pm.model_id = project.model_id
), 'off');
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run app/test/migrate.test.ts`
Expected: PASS, 14 test.

- [ ] **Step 5: Run the whole suite**

Run: `npm test`
Expected: PASS — niente legge ancora la colonna nuova, e la vecchia è intatta.

- [ ] **Step 6: Commit**

```bash
git add app/main/db/migrations/018-project-reasoning.sql app/test/migrate.test.ts
git commit -m "feat(db): il livello di ragionamento si trasferisce sul progetto"
```

---

## Task 2: Il livello effettivo, in un posto solo

**Files:**
- Create: `app/main/projects/reasoning.ts`
- Test: `app/test/project-reasoning.test.ts`

**Interfaces:**
- Consumes: `project.reasoning_level` (Task 1)
- Produces: `reasoningOf(db: DatabaseSync, projectId: string): ReasoningLevel` — il livello **risolto**, cioè quello scritto ridotto a `"off"` quando il modello del progetto non dichiara `capabilities.reasoning`. È quello che i Task 3 usano per la chiave di cache e per le opzioni SDK. Il livello **scritto**, che è un'altra domanda, lo legge il Task 4 direttamente in SQL.

- [ ] **Step 1: Write the failing test**

`app/test/project-reasoning.test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run app/test/project-reasoning.test.ts`
Expected: FAIL — non risolve `../main/projects/reasoning.ts`.

- [ ] **Step 3: Write the implementation**

`app/main/projects/reasoning.ts`:

```ts
import type { DatabaseSync } from "node:sqlite";
import { REASONING_LEVELS, type ReasoningLevel } from "../../shared/dto.ts";

/**
 * Whether the catalogue says this model can think at all.
 *
 * Absent, unreadable or false all mean no, for the same reason `structuredOf`
 * reads its own column that way: an unknown is not a permission.
 */
function declaresReasoning(capabilities: string | null): boolean {
  if (capabilities === null) return false;
  try {
    return (JSON.parse(capabilities) as { reasoning?: unknown }).reasoning === true;
  } catch {
    return false;
  }
}

/**
 * The reasoning a project actually runs under.
 *
 * Two facts, and the resolution between them. The project's own level is a
 * property of the book since 018 — one novel may want the model to think and
 * another not, and before this they had to agree. The model's capability is
 * the catalogue's, and it can change under a project that never moved: the
 * level outlives the model it was chosen for.
 *
 * Where the model does not declare reasoning, the answer is `off`. It has to
 * be, because this value goes into the cache key: a project recording `max`
 * for a word that was never sent anywhere would carry a different name for the
 * same work than an identical project that had always said `off`. That is how
 * a setting starts lying — it writes down something that did not happen.
 *
 * Resolved on the way out and never on the way in: the stored level is
 * untouched, so a project that returns to a thinking model finds again what it
 * had asked for. What the screens show is that stored choice, read straight
 * from the row; what a run obeys is this.
 */
export function reasoningOf(db: DatabaseSync, projectId: string): ReasoningLevel {
  const row = db.prepare(`
    SELECT p.reasoning_level AS level, pm.capabilities AS capabilities
      FROM project p
      LEFT JOIN provider_model pm
        ON pm.provider_id = p.provider_id AND pm.model_id = p.model_id
     WHERE p.id = ?
  `).get(projectId) as { level: string | null; capabilities: string | null } | undefined;
  if (row === undefined) return "off";

  const level = REASONING_LEVELS.includes(row.level as ReasoningLevel)
    ? row.level as ReasoningLevel
    : "off";
  if (level === "off") return "off";
  return declaresReasoning(row.capabilities) ? level : "off";
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run app/test/project-reasoning.test.ts`
Expected: PASS, 7 test.

- [ ] **Step 5: Commit**

```bash
git add app/main/projects/reasoning.ts app/test/project-reasoning.test.ts
git commit -m "feat(main): il livello effettivo di un progetto in un posto solo"
```

---

## Task 3: I due punti di lettura cambiano soggetto

**Files:**
- Modify: `app/main/run/runtime.ts:20,443-450`
- Modify: `app/main/main.ts:20-21,380-384`
- Test: `app/test/run-runtime.test.ts`

**Interfaces:**
- Consumes: `reasoningOf(db, projectId)` (Task 2)
- Produces: da qui in poi nessun percorso di esecuzione legge `provider_model.reasoning_level`. Il Task 7 può toglierla.

- [ ] **Step 1: Write the failing test**

In fondo a `app/test/run-runtime.test.ts`. Il file ha già l'impalcatura per far partire un run: **riusa i suoi helper esistenti** (leggi le prime 60 righe prima di scrivere) invece di costruirne un'altra. Il caso da aggiungere:

```ts
/**
 * The key names the work, and the reasoning is part of what the work is. It
 * used to be read from the model's row, which meant two books on one model
 * could not disagree; now it comes from the book.
 */
it("keys the run by the reasoning the project chose, not the model's", async () => {
  const { db, projectId, start } = await launched();
  db.prepare("UPDATE provider_model SET capabilities = ?")
    .run(JSON.stringify({ toolCall: true, reasoning: true, structuredOutput: false, attachment: false }));

  db.prepare("UPDATE project SET reasoning_level = 'off' WHERE id = ?").run(projectId);
  await start();
  const off = (db.prepare("SELECT cache_key AS key FROM project WHERE id = ?")
    .get(projectId) as { key: string }).key;

  db.prepare("UPDATE project SET reasoning_level = 'max' WHERE id = ?").run(projectId);
  await start();
  const max = (db.prepare("SELECT cache_key AS key FROM project WHERE id = ?")
    .get(projectId) as { key: string }).key;

  expect(max).not.toBe(off);
});
```

`launched()` e `start()` sono i nomi degli helper di quel file: **adattali a come si chiamano davvero lì**. Se il file non ne ha, il caso equivalente si può scrivere contro `projectCacheKey` in `app/test/cache-key.test.ts`, passando il valore che `reasoningOf` restituisce.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run app/test/run-runtime.test.ts`
Expected: FAIL — le due chiavi sono uguali, perché il livello viene ancora dal modello (che non l'ha).

- [ ] **Step 3: Change the two readers**

In `app/main/run/runtime.ts`, togli `reasoningOf` dall'import di `../providers/store.ts` (riga 20) e aggiungi:

```ts
import { reasoningOf } from "../projects/reasoning.ts";
```

Poi, alle righe 448-450, sostituisci:

```ts
    const reasoning = configured?.provider_id != null && configured.model_id != null
      ? reasoningOf(db, configured.provider_id, configured.model_id)
      : "off";
```

con:

```ts
    // The book's own choice, resolved against what its model can actually do.
    // It used to be the model's, which meant every project on that model had
    // to agree with it.
    const reasoning = reasoningOf(db, projectId);
```

In `app/main/main.ts`, togli `reasoningOf` dall'import di `providers/store.ts` (righe 20-21) e aggiungi accanto agli altri import di `./projects/`:

```ts
import { reasoningOf } from "./projects/reasoning.ts";
```

Poi alla riga 383, dentro `resolveProviderOptions`, sostituisci
`reasoningOf(db, row.providerId, row.modelId),` con:

```ts
          reasoningOf(db, projectId),
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run app/test/run-runtime.test.ts`
Expected: PASS.

- [ ] **Step 5: Typecheck and run everything**

Run: `npm run typecheck && npm test`
Expected: PASS. `reasoningOf` in `providers/store.ts` non ha più chiamanti in produzione ma esiste ancora, quindi `providers.test.ts` passa immutato.

- [ ] **Step 6: Commit**

```bash
git add app/main/run/runtime.ts app/main/main.ts app/test/run-runtime.test.ts
git commit -m "fix(run): la corsa chiede al libro quanto pensare, non al modello"
```

---

## Task 4: Il livello attraversa il confine IPC

**Files:**
- Modify: `app/shared/dto.ts` (`ProjectDetail`, `UpdateProjectRequest`)
- Modify: `app/main/projects/detail.ts` (`DetailRow`, la `SELECT`, il mapping)
- Modify: `app/main/ipc.ts:276-313` (`project.update`)
- Test: `app/test/project-detail.test.ts`, `app/test/ipc.test.ts`

**Interfaces:**
- Consumes: la colonna del Task 1
- Produces:
  - `ProjectDetail.reasoningLevel: ReasoningLevel` — **la scelta scritta**, non il livello risolto: le schermate devono mostrare quel che l'utente ha chiesto, anche se il modello di adesso non lo onora.
  - `UpdateProjectRequest.reasoningLevel?: ReasoningLevel` — assente significa «lascialo com'è», come `autoAcceptTerms`.

- [ ] **Step 1: Write the failing tests**

In `app/test/project-detail.test.ts`, accanto ai casi esistenti (riusa i loro helper di seed):

```ts
it("carries the reasoning the project chose, not the one it will run under", () => {
  // Chosen `high` on a model that cannot think: the screen must still show
  // `high`, because that is what the user asked for and what comes back the
  // moment the project returns to a model that can.
  db.prepare("UPDATE project SET reasoning_level = 'high' WHERE id = ?").run(projectId);
  db.prepare("UPDATE provider_model SET capabilities = ?")
    .run(JSON.stringify({ toolCall: true, reasoning: false, structuredOutput: true, attachment: false }));
  expect(projectDetail(db, projectId)!.reasoningLevel).toBe("high");
});
```

In `app/test/ipc.test.ts`, accanto ai casi di `project.update`:

```ts
it("writes the reasoning level a patch names", async () => {
  await handlers["project.update"]!({ id: projectId, reasoningLevel: "max" });
  expect(levelOf(db, projectId)).toBe("max");
});

/** Silence means "leave it", the same as every other field of the patch. */
it("leaves the reasoning level alone when the patch says nothing", async () => {
  await handlers["project.update"]!({ id: projectId, reasoningLevel: "low" });
  await handlers["project.update"]!({ id: projectId, description: "another" });
  expect(levelOf(db, projectId)).toBe("low");
});
```

con, in cima al file accanto agli altri helper:

```ts
const levelOf = (db: DatabaseSync, id: string) =>
  (db.prepare("SELECT reasoning_level AS level FROM project WHERE id = ?")
    .get(id) as { level: string }).level;
```

Adatta `handlers`, `db` e `projectId` ai nomi che quel file usa già.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run app/test/project-detail.test.ts app/test/ipc.test.ts`
Expected: FAIL — `reasoningLevel` non esiste su `ProjectDetail`, e la patch lo ignora.

- [ ] **Step 3: Add the field to the DTOs**

In `app/shared/dto.ts`, dentro `UpdateProjectRequest`, dopo `autoAcceptExclusions?: boolean;`:

```ts
  /**
   * How hard the model should think for this book. Absent means "leave it".
   *
   * A property of the project since 018: one model may serve a novel and a
   * technical manual, and they are allowed to disagree about this.
   */
  reasoningLevel?: ReasoningLevel;
```

Dentro `ProjectDetail`, dopo `autoAcceptExclusions: boolean;`:

```ts
  /**
   * The level this book asked for — the stored choice, not what a run will
   * obey. The two differ when the chosen model declares no reasoning: the run
   * resolves to `off` (see `projects/reasoning.ts`) while the choice stands,
   * ready for the moment the project moves back to a model that thinks.
   */
  reasoningLevel: ReasoningLevel;
```

- [ ] **Step 4: Carry it through `projectDetail`**

In `app/main/projects/detail.ts`: aggiungi a `DetailRow`, dopo `auto_accept_exclusions: number;`:

```ts
  reasoning_level: string;
```

Nella `SELECT`, accanto a `p.auto_accept_terms, p.auto_accept_exclusions`, aggiungi `p.reasoning_level`. Nel `return`, dopo `autoAcceptExclusions:`:

```ts
    // The choice as written, not as a run would resolve it: see the DTO.
    reasoningLevel: REASONING_LEVELS.includes(row.reasoning_level as ReasoningLevel)
      ? row.reasoning_level as ReasoningLevel
      : "off",
```

e importa `REASONING_LEVELS` e `ReasoningLevel` da `../../shared/dto.ts`.

- [ ] **Step 5: Let the patch write it**

In `app/main/ipc.ts:276-279`, aggiungi `reasoningLevel` al destructuring. Nella `UPDATE` (riga 303-304), dopo `auto_accept_exclusions`:

```sql
                 reasoning_level = coalesce(?, reasoning_level),
```

e nel `.run(...)`, nella stessa posizione dell'elenco dei parametri (subito dopo quello di `autoAcceptExclusions`):

```ts
          reasoningLevel ?? null,
```

**Attenzione all'ordine:** i `?` sono posizionali e l'ultimo argomento prima di `id` è il secondo `sourceLanguage ?? null` che serve al `CASE`. Il parametro nuovo va inserito **prima** di quello, nella stessa posizione in cui `reasoning_level` compare nella `SET`.

- [ ] **Step 6: Run tests to verify they pass**

Run: `npx vitest run app/test/project-detail.test.ts app/test/ipc.test.ts`
Expected: PASS.

- [ ] **Step 7: Typecheck and run everything**

Run: `npm run typecheck && npm test`
Expected: PASS. Il typecheck del renderer segnala eventuali costruzioni di `ProjectDetail` nelle spec: aggiungi `reasoningLevel: "off"` dove mancasse.

- [ ] **Step 8: Commit**

```bash
git add app/shared/dto.ts app/main/projects/detail.ts app/main/ipc.ts \
        app/test/project-detail.test.ts app/test/ipc.test.ts
git commit -m "feat(app): il livello di ragionamento attraversa il confine IPC"
```

---

## Task 5: Le due schermate del progetto scelgono il livello

**Files:**
- Modify: `app/renderer/src/app/new-project/new-project.{ts,html}`
- Modify: `app/renderer/src/app/project/side/project-settings.{ts,html}`
- Modify: `app/locales/en.json`, `app/locales/it.json`
- Test: `app/renderer/src/app/new-project/new-project.spec.ts`, `app/renderer/src/app/project/side/project-settings.spec.ts`

**Interfaces:**
- Consumes: `ProjectDetail.reasoningLevel`, `UpdateProjectRequest.reasoningLevel` (Task 4)
- Produces: le due schermate mandano il livello dentro `project.update`. Da qui la schermata dei provider non serve più a niente su questo fronte (Task 6).

- [ ] **Step 1: Add the strings**

In `app/locales/it.json`, dentro `newProject`:

```json
    "reasoning": "Ragionamento",
    "reasoningHint": "Cambiare il ragionamento rinomina il lavoro: le unità già tradotte smettono di contare.",
    "reasoningLevels": { "off": "Nessuno", "low": "Poco", "high": "Molto", "max": "Il massimo" },
```

In `app/locales/en.json`, dentro `newProject`:

```json
    "reasoning": "Reasoning",
    "reasoningHint": "Changing the reasoning renames the work: units already translated stop counting.",
    "reasoningLevels": { "off": "None", "low": "Low", "high": "High", "max": "The most" },
```

Le chiavi sotto `providers` restano dove sono fino al Task 6, che le toglie.

- [ ] **Step 2: Write the failing tests**

In `app/renderer/src/app/new-project/new-project.spec.ts` — nota che le costanti `priced` in cima al file dovranno dichiarare un modello che ragiona:

```ts
/**
 * The level belongs to the book. It is offered only where the model says it
 * can think, because a control that changes nothing is a control that lies.
 */
it("sends the chosen reasoning level with the project", async () => {
  const { fixture, invoke } = mount();
  await chosen(fixture);

  fixture.componentInstance.pickProvider("pv1");
  fixture.componentInstance.pickModel("m1");
  fixture.componentInstance.reasoningLevel.set("max");
  await fixture.componentInstance.create();

  const sent = calls(invoke, "project.update")[0]![1] as Record<string, unknown>;
  expect(sent).toMatchObject({ reasoningLevel: "max" });
});

it("offers the control only for a model that declares it can reason", async () => {
  const { fixture } = mount();
  await chosen(fixture);

  fixture.componentInstance.pickProvider("pv1");
  fixture.componentInstance.pickModel("m1");   // capabilities.reasoning === true
  fixture.detectChanges();
  expect(fixture.nativeElement.querySelector("[data-testid=reasoning]")).not.toBeNull();

  fixture.componentInstance.pickModel("m2");   // declares nothing
  fixture.detectChanges();
  expect(fixture.nativeElement.querySelector("[data-testid=reasoning]")).toBeNull();
});

/** No dialog stands in the way; the warning is on the screen before the click. */
it("shows the cost of changing it, without asking anything", async () => {
  const { fixture } = mount();
  await chosen(fixture);
  fixture.componentInstance.pickProvider("pv1");
  fixture.componentInstance.pickModel("m1");
  fixture.detectChanges();

  expect((fixture.nativeElement.querySelector("[data-testid=reasoning-hint]") as HTMLElement)
    .textContent).toContain(phrases.newProject["reasoningHint"]!);
});
```

E in `project-settings.spec.ts` l'equivalente: il livello arriva dal progetto (`reasoningLevel: "high"` in `ProjectDetail`), compare nel controllo, e riparte dentro `project.update`.

- [ ] **Step 3: Run tests to verify they fail**

Run: `npm run test:ui -w app`
Expected: FAIL — `reasoningLevel` non esiste sui componenti.

- [ ] **Step 4: Implement in `new-project.ts`**

Aggiungi l'import del tipo e delle costanti:

```ts
import { REASONING_LEVELS, type ReasoningLevel } from "../../../../shared/dto.js";
```

Accanto agli altri signal:

```ts
  readonly reasoningLevel = signal<ReasoningLevel>("off");
  readonly reasoningLevels = REASONING_LEVELS;

  /**
   * The chosen model, when it says it can think.
   *
   * A model that declares nothing is not a yes: an unknown is not permission,
   * and a control offered over one would send a word nowhere.
   */
  readonly canReason = computed(() => {
    const model = this.chosenProvider()?.models.find((m) => m.id === this.modelId()) ?? null;
    return model?.capabilities?.reasoning === true;
  });
```

In `create()` (riga 129), aggiungi al payload:

```ts
      reasoningLevel: this.reasoningLevel(),
```

- [ ] **Step 5: Implement in `new-project.html`**

Subito dopo il blocco `@if (chosenProvider(); as provider) { … modello … }`:

```html
    @if (canReason()) {
      <label>
        {{ t('newProject.reasoning') }}
        <select class="select" data-testid="reasoning" [ngModel]="reasoningLevel()"
                (ngModelChange)="reasoningLevel.set($event)">
          @for (level of reasoningLevels; track level) {
            <option [value]="level">{{ t('newProject.reasoningLevels.' + level) }}</option>
          }
        </select>
        <small data-testid="reasoning-hint">{{ t('newProject.reasoningHint') }}</small>
      </label>
    }
```

- [ ] **Step 6: Implement in `project-settings.ts` and `.html`**

Gli stessi `reasoningLevel`, `reasoningLevels` e `canReason` del passo 4. In `#load()`, accanto agli altri:

```ts
    this.reasoningLevel.set(found.reasoningLevel);
```

In `save()`, dentro il payload di `project.update`:

```ts
        reasoningLevel: this.reasoningLevel(),
```

E in `contractChanged()`, il livello va aggiunto alla condizione — cambia la chiave di cache esattamente come il modello e le lingue:

```ts
    return this.modelId() !== found.modelId
      || this.reasoningLevel() !== found.reasoningLevel
      || this.targetLanguage() !== found.targetLanguage
      || source !== found.sourceLanguage;
```

Il template ripete il blocco del passo 5 con `data-testid="edit-reasoning"` e `data-testid="edit-reasoning-hint"`.

**Nota sul dialogo:** `save()` conserva il suo `ui.confirm` su `contractChanged()`, e ora il livello vi contribuisce. Non è il dialogo che lo spec §1.6 toglie — quello era il `confirm` della schermata dei provider, che chiedeva per *tutti* i progetti su un modello. Questo chiede per il libro che si ha davanti, quando ha davvero qualcosa da perdere (`progress.done > 0`), ed è già la regola di questa schermata per il modello e le lingue: escludere il ragionamento la renderebbe incoerente con sé stessa.

- [ ] **Step 7: Run tests to verify they pass**

Run: `npm run test:ui -w app`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add app/renderer/src/app/new-project app/renderer/src/app/project/side app/locales
git commit -m "feat(app): il ragionamento si sceglie dove si sceglie il libro"
```

---

## Task 6: La schermata dei provider lo lascia andare

**Files:**
- Modify: `app/renderer/src/app/settings/providers.html:53-70`
- Modify: `app/renderer/src/app/settings/providers.ts:528-577`
- Modify: `app/shared/channels.ts:162-166,239`
- Modify: `app/main/ipc.ts:590-592`
- Modify: `app/main/providers/store.ts` (via `reasoningOf` e `setReasoning`)
- Modify: `app/locales/{en,it}.json` (via `providers.reasoning*`)
- Test: `app/renderer/src/app/settings/providers.spec.ts`, `app/test/providers.test.ts`

**Interfaces:**
- Consumes: niente
- Produces: `provider.setReasoning` non esiste più; `providers/store.ts` non esporta più `reasoningOf` né `setReasoning`. `reasoningOptions` e `resolveProviderOptions` **restano** — sono il dialetto del provider, non la scelta.

- [ ] **Step 1: Delete the tests that describe the old place**

Da `app/renderer/src/app/settings/providers.spec.ts` togli i casi del ragionamento (quelli che invocano `provider.setReasoning` o cercano `[data-testid^=reasoning-]`). Da `app/test/providers.test.ts` togli i casi di `reasoningOf`/`setReasoning` e il campo `reasoningLevel` dai letterali `ProviderModel` **non ancora**: quello è il Task 7, che toglie la proprietà dal DTO. Qui sparisce solo ciò che riguarda la scelta.

- [ ] **Step 2: Run the suites to see them red for the right reason**

Run: `npm run test:ui -w app && npx vitest run app/test/providers.test.ts`
Expected: PASS — togliere test non rompe niente. È il passo che apre la strada, non quello che prova qualcosa: la prova che il comportamento nuovo esiste l'ha data il Task 5.

- [ ] **Step 3: Remove the control from the template**

In `app/renderer/src/app/settings/providers.html`, cancella le righe 53-70: il commento `One-way bound on purpose…`, il blocco `@if (canReason(provider); as chosen) { <label…> }` per intero. Il `<select>` di Verifica (44-52) e il bottone restano.

- [ ] **Step 4: Remove the methods**

In `app/renderer/src/app/settings/providers.ts`, cancella `canReason` (col suo commento), `reasoningLevels`, `reasoningOf` e `setReasoning` (righe 528-577). Togli `REASONING_LEVELS`/`ReasoningLevel` dagli import se non restano altri usi.

- [ ] **Step 5: Remove the channel**

In `app/shared/channels.ts`, cancella la voce `"provider.setReasoning"` (definizione, righe 162-166) e il suo nome dall'elenco a riga 239. In `app/main/ipc.ts`, cancella l'handler alle righe 590-592.

- [ ] **Step 6: Remove the store functions**

In `app/main/providers/store.ts`, cancella `reasoningOf` (righe 385-394 circa) e `setReasoning` (396-404 circa), coi loro commenti. **Non toccare** `REASONING`, `reasoningOptions`, `resolveProviderOptions`: sono il dialetto, e il Task 3 li lascia in servizio.

- [ ] **Step 7: Remove the strings**

Da `app/locales/en.json` e `it.json`, togli `providers.reasoning` e `providers.reasoningLevels`. Le copie sotto `newProject` sono quelle in uso dal Task 5.

- [ ] **Step 8: Typecheck and run everything**

Run: `npm run typecheck && npm test`
Expected: PASS.

- [ ] **Step 9: Commit**

```bash
git add app/renderer/src/app/settings app/shared/channels.ts app/main/ipc.ts \
        app/main/providers/store.ts app/locales app/test/providers.test.ts
git commit -m "refactor(app): la schermata dei provider non decide più per i libri"
```

---

## Task 7: La colonna vecchia sparisce

**Files:**
- Create: `app/main/db/migrations/019-model-reasoning-gone.sql`
- Modify: `app/shared/dto.ts` (`ProviderModel`)
- Modify: `app/main/providers/store.ts` (`ModelRow`, `writeModels`, `modelsOf`)
- Modify: `app/main/catalog/enrich.ts:27`
- Modify: `app/renderer/src/app/settings/providers.ts:306`
- Test: `app/test/migrate.test.ts`

**Interfaces:**
- Consumes: niente legge più `provider_model.reasoning_level` (Task 3 e 6)
- Produces: `ProviderModel` senza `reasoningLevel`. Ogni letterale nei test perde quel campo.

- [ ] **Step 1: Write the failing test**

In `app/test/migrate.test.ts`, dentro il `describe` del Task 1:

```ts
it("takes the column off the model, keeping the models themselves", () => {
  const db = openDatabase(":memory:");
  upTo(db, "019-model-reasoning-gone");
  seed(db, "high");
  migrate(db, loadMigrations("app/main/db/migrations"));

  const columns = db.prepare("PRAGMA table_info(provider_model)").all() as Array<{ name: string }>;
  expect(columns.map((column) => column.name)).not.toContain("reasoning_level");
  // The model is still there, and so is what the catalogue knew about it.
  const kept = db.prepare("SELECT model_id AS id FROM provider_model").all() as Array<{ id: string }>;
  expect(kept.map((row) => row.id)).toEqual(["m1"]);
  // And the project keeps the level it inherited in 018.
  expect(levelOf(db)).toBe("high");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run app/test/migrate.test.ts`
Expected: FAIL — la colonna c'è ancora.

- [ ] **Step 3: Write the migration**

`app/main/db/migrations/019-model-reasoning-gone.sql`:

```sql
-- The model stops having an opinion about the reasoning.
--
-- 018 moved the level onto the project and nothing has read this column since;
-- leaving it would leave two places to look and one of them wrong.
--
-- Rebuilt rather than dropped: SQLite refuses DROP COLUMN on a column named in
-- a CHECK constraint, and this one is. Same shape as 012, which built this
-- table in the first place — read backwards.
CREATE TABLE provider_model_new (
  id              TEXT PRIMARY KEY,
  provider_id     TEXT NOT NULL REFERENCES provider (id) ON DELETE CASCADE,
  model_id        TEXT NOT NULL,
  display_name    TEXT,
  context_window  INTEGER,
  price_in        REAL,
  price_out       REAL,
  capabilities    TEXT,
  refused         TEXT,
  UNIQUE (provider_id, model_id)
);
INSERT INTO provider_model_new (id, provider_id, model_id, display_name,
                                context_window, price_in, price_out, capabilities, refused)
  SELECT id, provider_id, model_id, display_name,
         context_window, price_in, price_out, capabilities, refused
    FROM provider_model;
DROP TABLE provider_model;
ALTER TABLE provider_model_new RENAME TO provider_model;
```

Lo schema qui sopra è quello reale, verificato applicando ogni migrazione a un database vuoto: dopo la 012, l'unica che tocca `provider_model` è la 016, che aggiunge `refused TEXT`. La tabella nuova riproduce il corrente esattamente, meno la colonna che se ne va.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run app/test/migrate.test.ts`
Expected: PASS.

- [ ] **Step 5: Remove the field from the DTO and its readers**

In `app/shared/dto.ts`, togli `reasoningLevel: ReasoningLevel | null;` da `ProviderModel` (riga 408). `REASONING_LEVELS` e `ReasoningLevel` **restano esportati**: `ProjectDetail` e `UpdateProjectRequest` li usano.

In `app/main/providers/store.ts`: togli `reasoning_level` da `ModelRow`; dalla `INSERT` e dal `.run()` di `writeModels`; dalla `SELECT` di `modelsOf` e dall'oggetto che costruisce.

In `app/main/catalog/enrich.ts`, togli la riga 27 `reasoningLevel: null,`.

In `app/renderer/src/app/settings/providers.ts:306`, togli `reasoningLevel: null` dal letterale di `pickLocal`.

- [ ] **Step 6: Follow the typecheck through the tests**

Run: `npm run typecheck`
Expected: errori nei letterali `ProviderModel` delle spec e dei test (`providers.test.ts`, `new-project.spec.ts`, `project-settings.spec.ts`, `side.spec.ts`, `library.spec.ts`, `catalog*.test.ts`, `shape.test.ts`, `resolve.test.ts`). Togli `reasoningLevel: null` da ognuno finché il typecheck è pulito.

- [ ] **Step 7: Run everything**

Run: `npm test`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add app/main/db/migrations/019-model-reasoning-gone.sql app/shared/dto.ts \
        app/main/providers/store.ts app/main/catalog/enrich.ts \
        app/renderer/src/app/settings/providers.ts app/test app/renderer/src/app
git commit -m "refactor(db): un modello non ha più un'opinione sul ragionamento"
```

---

## Task 8: Il combobox

**Files:**
- Create: `app/renderer/src/app/core/model-picker.ts`
- Create: `app/renderer/src/app/core/model-picker.html`
- Create: `app/renderer/src/app/core/model-picker.css`
- Test: `app/renderer/src/app/core/model-picker.spec.ts`

**Interfaces:**
- Consumes: `ProviderModel` da `shared/dto.ts` (senza `reasoningLevel`, dal Task 7)
- Produces: `<bb-model-picker [models]="…" [modelId]="…" (chosen)="…">`, cioè la classe `ModelPicker` con `models = input.required<ProviderModel[]>()`, `modelId = input<string | null>(null)`, `chosen = output<string>()`. Il Task 9 la innesta in tre punti.

- [ ] **Step 1: Write the failing test**

`app/renderer/src/app/core/model-picker.spec.ts`:

```ts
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

function mount(chosenId: string | null = null) {
  TestBed.configureTestingModule({
    imports: [ModelPicker],
    providers: [...provideI18n("it")],
  });
  const fixture = TestBed.createComponent(ModelPicker);
  fixture.componentRef.setInput("models", models);
  fixture.componentRef.setInput("modelId", chosenId);
  fixture.detectChanges();
  return fixture;
}

const rows = (fixture: ReturnType<typeof mount>) =>
  [...fixture.nativeElement.querySelectorAll("[data-testid=model-option]")]
    .map((row) => (row as HTMLElement).getAttribute("data-model-id"));

const field = (fixture: ReturnType<typeof mount>) =>
  fixture.nativeElement.querySelector("[data-testid=model-field]") as HTMLInputElement;

function type(fixture: ReturnType<typeof mount>, text: string) {
  fixture.componentInstance.open();
  fixture.componentInstance.filter(text);
  fixture.detectChanges();
}

describe("ModelPicker", () => {
  it("lists the models by name, whatever order they arrived in", () => {
    const fixture = mount();
    fixture.componentInstance.open();
    fixture.detectChanges();
    expect(rows(fixture)).toEqual([
      "anthropic/claude-3.7-sonnet",
      "anthropic/claude-sonnet-4.5",
      "openai/gpt-5",
    ]);
  });

  it("narrows as you type, on the name", () => {
    const fixture = mount();
    type(fixture, "claude sonn");
    expect(rows(fixture)).toEqual(["anthropic/claude-sonnet-4.5"]);
  });

  /** On OpenRouter the id is the name people know a model by. */
  it("narrows on the id too", () => {
    const fixture = mount();
    type(fixture, "openai/");
    expect(rows(fixture)).toEqual(["openai/gpt-5"]);
  });

  /** Tokens in AND, so word order is not something anyone has to guess. */
  it("finds the same rows whatever order the words come in", () => {
    const fixture = mount();
    type(fixture, "sonnet claude");
    expect(rows(fixture)).toEqual([
      "anthropic/claude-3.7-sonnet",
      "anthropic/claude-sonnet-4.5",
    ]);
  });

  it("says how many of how many, so an empty list explains itself", () => {
    const fixture = mount();
    type(fixture, "claude");
    expect((fixture.nativeElement.querySelector("[data-testid=model-count]") as HTMLElement)
      .textContent).toContain("2");
    type(fixture, "nothing matches this");
    expect(rows(fixture)).toEqual([]);
    expect(fixture.nativeElement.querySelector("[data-testid=model-count]")).not.toBeNull();
  });

  it("shows the chosen model's name when it is closed", () => {
    const fixture = mount("openai/gpt-5");
    expect(field(fixture).value).toBe("GPT-5");
  });

  it("emits the model the arrows and Enter land on", () => {
    const fixture = mount();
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
  it("puts the chosen name back when it is dismissed, choosing nothing", () => {
    const fixture = mount("openai/gpt-5");
    const emitted: string[] = [];
    fixture.componentInstance.chosen.subscribe((id: string) => emitted.push(id));

    type(fixture, "claude sonn");
    fixture.componentInstance.dismiss();
    fixture.detectChanges();

    expect(field(fixture).value).toBe("GPT-5");
    expect(emitted).toEqual([]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:ui -w app`
Expected: FAIL — non risolve `./model-picker`.

- [ ] **Step 3: Write the component**

`app/renderer/src/app/core/model-picker.ts`:

```ts
import {
  ChangeDetectionStrategy, Component, computed, input, output, signal,
} from "@angular/core";
import { TranslocoDirective } from "@jsverse/transloco";
import type { ProviderModel } from "../../../../shared/dto.js";

/**
 * A model, chosen out of however many the endpoint serves.
 *
 * It replaces a `<select>` that worked only because the catalogue's providers
 * offer ten models each. OpenRouter offers hundreds, in the order its `/models`
 * happened to list them, and scrolling that is not choosing — it is giving up.
 *
 * The filtering is here and not in the main process because `providers.list`
 * has already handed the renderer every model: a round trip would fetch what
 * is in hand, and add a latency to something that answers on each keystroke.
 *
 * The order is this component's too. `modelsOf` returns them in the order the
 * endpoint declared, which is a fact about the endpoint worth keeping; sorting
 * is a question of presentation, and belongs where the presenting happens.
 */
@Component({
  selector: "bb-model-picker",
  standalone: true,
  imports: [TranslocoDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./model-picker.html",
  styleUrl: "./model-picker.css",
})
export class ModelPicker {
  readonly models = input.required<ProviderModel[]>();
  readonly modelId = input<string | null>(null);
  readonly chosen = output<string>();

  readonly opened = signal(false);
  readonly query = signal("");
  readonly active = signal(0);

  private readonly byName = computed(() =>
    [...this.models()].sort((a, b) =>
      (a.displayName || a.id).localeCompare(b.displayName || b.id)));

  /**
   * Every word of the query has to appear somewhere, in the name or in the id.
   * The AND is what lets "sonnet claude" and "claude sonnet" find the same
   * rows: nobody should have to guess the order they were written in.
   */
  readonly shown = computed(() => {
    const words = this.query().toLowerCase().split(/\s+/).filter((word) => word !== "");
    if (words.length === 0) return this.byName();
    return this.byName().filter((model) => {
      const haystack = `${model.displayName} ${model.id}`.toLowerCase();
      return words.every((word) => haystack.includes(word));
    });
  });

  /** What the closed field reads: the choice, by the name it is known by. */
  readonly label = computed(() => {
    const found = this.models().find((model) => model.id === this.modelId());
    return found === undefined ? "" : (found.displayName || found.id);
  });

  /** What the field shows: the query while choosing, the choice while not. */
  readonly text = computed(() => this.opened() ? this.query() : this.label());

  open(): void {
    this.opened.set(true);
    this.query.set("");
    this.active.set(0);
  }

  filter(text: string): void {
    this.query.set(text);
    // The highlight cannot outlive the list it pointed into.
    this.active.set(0);
  }

  move(by: number): void {
    const last = this.shown().length - 1;
    if (last < 0) return;
    this.active.set(Math.min(Math.max(this.active() + by, 0), last));
  }

  /** Choosing closes it; the parent decides what the choice means. */
  take(): void {
    const model = this.shown()[this.active()];
    if (model === undefined) return;
    this.opened.set(false);
    this.query.set("");
    this.chosen.emit(model.id);
  }

  pick(id: string): void {
    this.opened.set(false);
    this.query.set("");
    this.chosen.emit(id);
  }

  /**
   * Escape and blur put the choice back and choose nothing.
   *
   * The box is a view of what is stored, never a half-typed value somebody
   * could leave behind: a field reading "claude sonn" over a project running
   * another model is a screen saying something untrue.
   */
  dismiss(): void {
    this.opened.set(false);
    this.query.set("");
  }
}
```

- [ ] **Step 4: Write the template**

`app/renderer/src/app/core/model-picker.html`:

```html
<div class="picker" *transloco="let t">
  <input
    class="input picker__field"
    type="text"
    role="combobox"
    autocomplete="off"
    data-testid="model-field"
    [attr.aria-expanded]="opened()"
    [attr.aria-activedescendant]="opened() ? 'model-option-' + active() : null"
    [value]="text()"
    (focus)="open()"
    (input)="filter($any($event.target).value)"
    (blur)="dismiss()"
    (keydown.arrowdown)="$event.preventDefault(); move(1)"
    (keydown.arrowup)="$event.preventDefault(); move(-1)"
    (keydown.enter)="$event.preventDefault(); take()"
    (keydown.escape)="dismiss()" />

  @if (opened()) {
    <ul class="picker__list" role="listbox">
      @for (model of shown(); track model.id; let i = $index) {
        <!-- mousedown, not click: blur fires first and would close the list
             out from under the pointer. -->
        <li
          class="picker__row"
          role="option"
          [id]="'model-option-' + i"
          [class.picker__row--active]="i === active()"
          [attr.aria-selected]="model.id === modelId()"
          [attr.data-model-id]="model.id"
          data-testid="model-option"
          (mousedown)="$event.preventDefault(); pick(model.id)">
          <span class="picker__name">{{ model.displayName || model.id }}</span>
          <span class="picker__id">{{ model.id }}</span>
          <!-- Prices only where the catalogue declared them: half a price is
               no price, and an invented one reads like a promise. -->
          @if (model.priceIn !== null && model.priceOut !== null) {
            <span class="picker__price">{{ model.priceIn }} / {{ model.priceOut }}</span>
          }
        </li>
      }
      <li class="picker__count" data-testid="model-count">
        {{ t('models.count', { shown: shown().length, total: models().length }) }}
      </li>
    </ul>
  }
</div>
```

- [ ] **Step 5: Add the string and a minimal stylesheet**

In `app/locales/it.json`, al livello più esterno:

```json
  "models": { "count": "{{shown}} di {{total}} modelli" },
```

In `app/locales/en.json`:

```json
  "models": { "count": "{{shown}} of {{total}} models" },
```

`app/renderer/src/app/core/model-picker.css` — segui le convenzioni degli altri `.css` del renderer (daisyUI + classi BEM); il minimo che serve è che la lista galleggi sopra il resto e scorra:

```css
.picker { position: relative; }
.picker__list {
  position: absolute; z-index: 10; inset-inline: 0;
  max-height: 18rem; overflow-y: auto;
  background: var(--color-base-100); border: 1px solid var(--color-base-300);
  border-radius: 0.5rem; margin-top: 0.25rem; padding: 0.25rem;
}
.picker__row { display: grid; gap: 0 0.5rem; padding: 0.375rem 0.5rem; cursor: pointer; border-radius: 0.375rem; }
.picker__row--active, .picker__row:hover { background: var(--color-base-200); }
.picker__id, .picker__price { font-size: 0.75rem; opacity: 0.6; }
.picker__count { padding: 0.375rem 0.5rem; font-size: 0.75rem; opacity: 0.6; }
```

- [ ] **Step 6: Run test to verify it passes**

Run: `npm run test:ui -w app`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add app/renderer/src/app/core/model-picker.ts app/renderer/src/app/core/model-picker.html \
        app/renderer/src/app/core/model-picker.css app/renderer/src/app/core/model-picker.spec.ts \
        app/locales
git commit -m "feat(app): un elenco di modelli che si cerca e si ordina"
```

---

## Task 9: I tre innesti

**Files:**
- Modify: `app/renderer/src/app/new-project/new-project.{ts,html}`
- Modify: `app/renderer/src/app/project/side/project-settings.{ts,html}`
- Modify: `app/renderer/src/app/settings/providers.{ts,html}`
- Test: le tre spec corrispondenti

**Interfaces:**
- Consumes: `ModelPicker` (Task 8)
- Produces: niente di nuovo. I `data-testid` restano quelli di prima — `model`, `edit-model`, `verify-model-<id>` — così i test cambiano nel modo di interrogare, non nel bersaglio.

- [ ] **Step 1: Update the existing specs**

Nelle tre spec, i casi che oggi leggono un `<select>` passano al combobox. Il modo diretto è chiamare i metodi del componente ospite, che non cambiano (`pickModel`, `chooseModel`); dove una spec verifica il DOM, il bersaglio diventa `[data-testid=model] [data-testid=model-field]`. Aggiungi in `new-project.spec.ts` un caso che prova che l'innesto è vivo:

```ts
it("chooses the model through the picker", async () => {
  const { fixture } = mount();
  await chosen(fixture);
  fixture.componentInstance.pickProvider("pv1");
  fixture.detectChanges();

  const picker = fixture.nativeElement.querySelector("[data-testid=model]");
  expect(picker.querySelector("[data-testid=model-field]")).not.toBeNull();
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `npm run test:ui -w app`
Expected: FAIL — il `<select>` non ha `[data-testid=model-field]` dentro.

- [ ] **Step 3: Graft it into `new-project.html`**

Sostituisci il blocco del modello (righe 88-96) con:

```html
      <label>
        {{ t('newProject.model') }}
        <bb-model-picker
          data-testid="model"
          [models]="provider.models"
          [modelId]="modelId()"
          (chosen)="pickModel($event)" />
      </label>
```

e aggiungi `ModelPicker` agli `imports` del componente, con l'import da `../core/model-picker`.

- [ ] **Step 4: Graft it into `project-settings.html`**

Stessa sostituzione per il blocco delle righe 12-23, con `data-testid="edit-model"`. Aggiungi `ModelPicker` agli `imports` e l'import da `../../core/model-picker`.

- [ ] **Step 5: Graft it into `providers.html`**

Sostituisci il `<select>` di Verifica (righe 44-52) con:

```html
                <bb-model-picker
                  class="provider__model"
                  [attr.data-testid]="'verify-model-' + provider.id"
                  [models]="provider.models"
                  [modelId]="modelFor(provider)"
                  (chosen)="chooseModel(provider, $event)" />
```

Aggiungi `ModelPicker` agli `imports` e l'import da `../core/model-picker`.

- [ ] **Step 6: Run to verify they pass**

Run: `npm run test:ui -w app`
Expected: PASS.

- [ ] **Step 7: Typecheck and run everything**

Run: `npm run typecheck && npm test`
Expected: PASS — 443 core, 595 node, e la suite UI cresciuta dei casi nuovi.

- [ ] **Step 8: See it work**

Run: `npm start -w app`

Guarda con i tuoi occhi, perché nessuno di questi test lo fa: apri un progetto, filtra i modelli scrivendo, scegline uno con le frecce e l'invio, premi Esc a metà di una parola e verifica che il campo torni al modello scelto. Se hai un provider OpenRouter configurato, è lì che si vede se il lavoro è servito a qualcosa.

- [ ] **Step 9: Commit**

```bash
git add app/renderer/src/app
git commit -m "feat(app): i tre elenchi di modelli diventano ricercabili"
```

---

## Self-review

**Copertura dello spec:**

| Sezione | Task |
|---|---|
| §1.1 migrazione in due mosse | 1 e 7 (deviazione dichiarata) |
| §1.2 sparisce «non scelto» | 1 (`NOT NULL DEFAULT 'off'`) |
| §1.3 livello effettivo su modello che non ragiona | 2 |
| §1.4 dove vive, cosa resta | 2 e 3 |
| §1.5 interfacce | 4 e 6 (`CreateProjectRequest` escluso, dichiarato) |
| §1.6 schermate | 5 e 6 |
| §2.1 componente | 8 |
| §2.2 filtro nel renderer | 8 |
| §2.3 ordine per nome | 8 |
| §2.4 preselezione invariata | nessuna modifica a `new-project.ts:87`, di proposito |
| §2.5 campo come vista | 8 (`dismiss`) |
| §2.6 riga e conteggio | 8 |
| §2.7 tre innesti | 9 |
| §3 cosa si prova | in ogni task |

**Cosa il piano lascia all'esecutore.** Due punti dove il codice esatto dipende da helper di test che vanno letti sul momento, e dove il piano dice cosa cercare invece di inventare un nome: gli helper di `run-runtime.test.ts` (Task 3, Step 1) e quelli di `ipc.test.ts` (Task 4, Step 1). Sono verifiche, non decisioni.

**Ordine e reversibilità.** Ogni task lascia `npm test` verde. I task 1-3 sono invisibili all'utente; dal 5 il comportamento cambia; l'8 aggiunge senza sostituire; il 9 sostituisce. Un `git revert` di un singolo commit è sensato ovunque tranne fra 1 e 7, che vanno insieme o nessuno dei due.
