# Registro delle decisioni e riconciliazione — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Le rese che il modello sceglie durante una corsa vengono registrate, reimposte quando lo stesso termine ricompare, e riconciliate a fine corsa sulle unità tradotte prima che la resa si stabilizzasse.

**Architecture:** Il modello dichiara i nomi che ha reso in un campo opzionale della risposta strutturata — nessuna chiamata LLM aggiuntiva. Due guardie scartano le dichiarazioni non verificabili; quelle che passano vanno in una tabella chiavata per `cacheKey` e rientrano nei chunk successivi come termini `prefer` di forza minima. A fine traduzione una fase propria confronta il registro definitivo con quanto è stato scritto e rifà solo le unità in disaccordo.

**Tech Stack:** TypeScript ESM, Node 24.18.x, vitest, `node:sqlite`, Electron (app), Angular (renderer).

**Spec:** `docs/superpowers/specs/2026-09-06-registro-decisioni-e-tempi-verbali-design.md`

**Fuori perimetro:** §3 dello spec (controllo dei tempi verbali) ha un piano separato. Questo piano è spedibile da solo.

## Global Constraints

- Node **24.18.x**. Prima di qualunque comando: `export PATH="$HOME/.local/share/fnm/node-versions/v24.18.0/installation/bin:$PATH"`
- `core/` è ESM con import `.ts` espliciti e **solo sintassi cancellabile**: niente `enum`, niente `namespace`, niente parameter properties.
- `core/` non nomina provider, SDK o librerie di validazione. Uno schema è un oggetto semplice.
- Test: `npm test -w core` e `npm test -w app`. Tipi: `npm run typecheck`.
- I test del core stanno in `core/test/<nome>.test.ts`, con vitest (`describe`/`it`/`expect`) e fabbriche di dati in testa al file.
- Codice e commenti **in inglese**. Il piano e lo spec sono in italiano perché in italiano è avvenuta la progettazione.
- Un commit per task.
- Chi tocca `instructions.ts` **o `schema.ts`** alza `PROMPT_VERSION` nello stesso commit (Task 6 lo fa, e scrive la regola).

## File Structure

| File | Responsabilità |
|---|---|
| `core/translate/observed.ts` *(nuovo)* | Logica pura del registro: guardie sulle dichiarazioni, conteggio occorrenze, ordinamento e tetto. Nessun I/O. |
| `core/translate/reconcile.ts` *(nuovo)* | Logica pura: dato il registro definitivo e le traduzioni scritte, quali unità non concordano. |
| `core/translate/types.ts` | `ParsedResponse` guadagna `names`. |
| `core/translate/schema.ts` | `TRANSLATION_SCHEMA` guadagna `names`; `parseSchemaResponse` lo legge. |
| `core/translate/wire.ts` | `parseResponse` restituisce `names: []`; `preamble` marca le voci osservate. |
| `core/translate/terms.ts` | `mergeTerms` a tre livelli. |
| `core/translate/versions.ts` | `PROMPT_VERSION` sale; `CacheKeyInput` guadagna `registry`. |
| `core/translate/engine.ts` | Raccoglie le dichiarazioni, applica le guardie, persiste, e inietta il registro nei chunk. |
| `core/ports.ts` | `ProjectStore` guadagna `observed()` e `putObserved()`. |
| `app/main/db/migrations/017-observed-terms.sql` *(nuovo)* | Tabella `observed_term`. |
| `app/main/db/store.ts` | Implementa le due nuove operazioni del port. |
| `app/main/run/cache-key.ts` | Passa l'interruttore del registro alla chiave. |
| `app/main/run/orchestrator.ts` | La fase di riconciliazione. |
| `app/main/report/build.ts` | Rese auto-imposte, termini non stabiliti, consistenza pre-riconciliazione. |

---

### Task 1: Le guardie e il tetto del registro

**Files:**
- Create: `core/translate/observed.ts`
- Create: `core/test/observed.test.ts`

**Interfaces:**
- Consumes: `TranslationUnit` da `../epub/index.ts`, `TermEntry` da `../glossary/index.ts`, `foreignScript` da `./script.ts`
- Produces:
  - `interface Declaration { source: string; target: string }`
  - `interface ObservedTerm { source: string; target: string; unitId: string; occurrences: number }`
  - `function occurrences(units: TranslationUnit[], source: string): number`
  - `function observe(input: ObserveInput): ObservedTerm | null`
  - `function observedForChunk(observed: ObservedTerm[], units: TranslationUnit[]): TermEntry[]`
  - `const OBSERVED_MAX_CHARS = 400`, `OBSERVED_MAX_TERMS = 6`, `OBSERVED_MIN_OCCURRENCES = 2`

- [ ] **Step 1: Aggiungere `"observed"` all'origine dei termini**

In `core/glossary/types.ts`, riga 28, la union diventa:

```ts
  origin: "glossary" | "extracted" | "manual" | "observed";
```

Il commento sopra il campo non cambia. Nessun `switch` esaustivo consuma questo tipo — gli altri punti lo leggono da SQLite con un cast — quindi la modifica non si propaga.

- [ ] **Step 2: Scrivere il test che fallisce**

Crea `core/test/observed.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  observe, observedForChunk, occurrences,
  OBSERVED_MAX_TERMS, type ObservedTerm,
} from "../translate/observed.ts";
import type { TranslationUnit } from "../epub/index.ts";

const unit = (n: number, source: string): TranslationUnit => ({
  id: `c1.xhtml#${n}`, kind: "block", doc: "c1.xhtml", ordinal: n,
  range: [n, n + source.length], source, raw: source, state: "translate",
});

const seen = (source: string, target: string, occurrences: number): ObservedTerm =>
  ({ source, target, unitId: "c1.xhtml#1", occurrences });

describe("occurrences", () => {
  it("counts a term across every work unit", () => {
    const units = [unit(1, "The Shire is green."), unit(2, "Back to the Shire.")];
    expect(occurrences(units, "Shire")).toBe(2);
  });

  it("ignores units that are not work", () => {
    const code = { ...unit(2, "Shire"), state: "code" as const };
    expect(occurrences([unit(1, "Shire"), code], "Shire")).toBe(1);
  });
});

describe("observe", () => {
  const units = [unit(1, "The Shire is green."), unit(2, "Back to the Shire.")];
  const base = {
    unit: units[0], translation: "La Contea è verde.",
    targetLanguage: "it", units,
  };

  it("accepts a rendering that is present on both sides", () => {
    expect(observe({ ...base, declaration: { source: "Shire", target: "Contea" } }))
      .toEqual({ source: "Shire", target: "Contea", unitId: "c1.xhtml#1", occurrences: 2 });
  });

  it("refuses a rendering that is not in the translation", () => {
    expect(observe({ ...base, declaration: { source: "Shire", target: "Terra di Mezzo" } }))
      .toBeNull();
  });

  it("refuses a source the unit does not contain", () => {
    expect(observe({ ...base, declaration: { source: "Mordor", target: "Contea" } }))
      .toBeNull();
  });

  it("refuses a rendering written in a script the target language is not", () => {
    expect(observe({
      ...base, translation: "夏尔是绿色的。",
      declaration: { source: "Shire", target: "夏尔" },
    })).toBeNull();
  });

  it("refuses a term the book contains only once", () => {
    const once = [unit(1, "The Shire is green.")];
    expect(observe({
      ...base, units: once, unit: once[0],
      declaration: { source: "Shire", target: "Contea" },
    })).toBeNull();
  });
});

describe("observedForChunk", () => {
  const chunk = [unit(1, "Shire, Bree, Gondor, Rohan, Moria, Arnor, Lorien.")];

  it("keeps only the terms the chunk contains", () => {
    const terms = observedForChunk(
      [seen("Shire", "Contea", 9), seen("Mordor", "Mordor", 4)], chunk,
    );
    expect(terms.map((term) => term.source)).toEqual(["Shire"]);
  });

  it("renders an observed term as a weak preference with no note", () => {
    expect(observedForChunk([seen("Shire", "Contea", 9)], chunk)).toEqual([
      { source: "Shire", target: "Contea", rule: "prefer", origin: "observed" },
    ]);
  });

  it("orders by occurrences in the book, descending", () => {
    const terms = observedForChunk(
      [seen("Bree", "Brea", 3), seen("Shire", "Contea", 40)], chunk,
    );
    expect(terms.map((term) => term.source)).toEqual(["Shire", "Bree"]);
  });

  it("never sends more than the cap, keeping the most frequent", () => {
    const many = ["Shire", "Bree", "Gondor", "Rohan", "Moria", "Arnor", "Lorien"]
      .map((source, at) => seen(source, `${source}-it`, 100 - at));
    const terms = observedForChunk(many, chunk);
    expect(terms).toHaveLength(OBSERVED_MAX_TERMS);
    expect(terms[0].source).toBe("Shire");
  });

  it("stops at the character budget before the term cap", () => {
    const verbose = ["Shire", "Bree", "Gondor"].map((source, at) =>
      seen(source, "x".repeat(180), 100 - at));
    expect(observedForChunk(verbose, chunk).length).toBeLessThan(3);
  });
});
```

- [ ] **Step 3: Eseguire il test e verificare che fallisca**

```bash
export PATH="$HOME/.local/share/fnm/node-versions/v24.18.0/installation/bin:$PATH"
npm test -w core -- observed
```

Atteso: FAIL, `Failed to resolve import "../translate/observed.ts"`.

- [ ] **Step 4: Scrivere l'implementazione**

Crea `core/translate/observed.ts`:

```ts
import { isWork, type TranslationUnit } from "../epub/index.ts";
import type { TermEntry } from "../glossary/index.ts";
import { foreignScript } from "./script.ts";

/**
 * A rendering the model says it chose, and what it takes to believe it.
 *
 * The declaration costs nothing — it rides in the answer already being paid
 * for — which is what separates this from the memory systems that keep an
 * auxiliary model busy maintaining themselves. What it buys has to be earned
 * back here instead: a claim about a rendering is worth recording only when
 * both halves of it are visible in text we already hold.
 */
export interface Declaration {
  source: string;
  target: string;
}

export interface ObservedTerm {
  source: string;
  target: string;
  /** The unit whose translation first declared it, for the report. */
  unitId: string;
  /** How many work units of the book contain the source term. */
  occurrences: number;
}

/** The observed block's share of the scaffolding budget, in characters. */
export const OBSERVED_MAX_CHARS = 400;
/** So that one verbose entry cannot be the whole block. */
export const OBSERVED_MAX_TERMS = 6;
/**
 * A term the book contains once cannot be rendered inconsistently: there is no
 * second place to disagree with. Recording it spends budget on a risk that
 * does not exist.
 */
export const OBSERVED_MIN_OCCURRENCES = 2;

/** How many work units contain the term, counted the way `candidates.ts` counts. */
export function occurrences(units: TranslationUnit[], source: string): number {
  return units
    .filter((unit) => isWork(unit.state))
    .reduce((total, unit) => total + unit.source.split(source).length - 1, 0);
}

export interface ObserveInput {
  declaration: Declaration;
  /** The unit whose translation declared it. */
  unit: TranslationUnit;
  /** That unit's translation, as it will be stored. */
  translation: string;
  targetLanguage: string;
  /** Every unit of the book, for the occurrence count. */
  units: TranslationUnit[];
}

/**
 * The declaration as a fact, or nothing.
 *
 * Three refusals, and each one names a way a declaration can be about
 * something that did not happen. A rendering absent from the translation, or a
 * source absent from the unit, is a claim contradicted by the text beside it.
 * A rendering in the wrong script is the failure `candidates.ts` documents:
 * unchecked, it travels into every later chunk as an instruction, and that is
 * where the ideograms came from.
 */
export function observe(input: ObserveInput): ObservedTerm | null {
  const { source, target } = input.declaration;
  if (source === "" || target === "") return null;
  if (!input.unit.source.includes(source)) return null;
  if (!input.translation.includes(target)) return null;
  if (foreignScript(source, target, input.targetLanguage, { minLetters: 1 }) !== null) {
    return null;
  }

  const counted = occurrences(input.units, source);
  if (counted < OBSERVED_MIN_OCCURRENCES) return null;

  return { source, target, unitId: input.unit.id, occurrences: counted };
}

/** How a line of `preamble` will read, so the budget is spent on what is sent. */
function width(term: ObservedTerm): number {
  return `- ${term.source}: rendered as "${term.target}" elsewhere in this book`.length;
}

/**
 * The observed terms a chunk may carry: only what it contains, ordered by how
 * much of the book they hold together, and cut at the budget.
 *
 * Ordering matters twice. A name that appears eighty times binds more of the
 * book than one that appears three, so it is the one to spend the budget on.
 * And the tail of a long list is what a model omits first — cutting it costs
 * least exactly where it costs least.
 *
 * They are `prefer` and never `must`: this is a machine's first guess, and
 * `measureAdherence` counts a broken `must` as a defect. A guess must not be
 * able to create defects. They carry no `note` either — the field exists for a
 * person to say which sense a rule is about, and a guess has nothing to say.
 */
export function observedForChunk(
  observed: ObservedTerm[],
  units: TranslationUnit[],
): TermEntry[] {
  const text = units.map((unit) => unit.source).join("\n");
  const present = observed
    .filter((term) => text.includes(term.source))
    .sort((a, b) => b.occurrences - a.occurrences);

  const kept: TermEntry[] = [];
  let chars = 0;

  for (const term of present) {
    if (kept.length >= OBSERVED_MAX_TERMS) break;
    if (chars + width(term) > OBSERVED_MAX_CHARS) break;
    chars += width(term);
    kept.push({
      source: term.source, target: term.target, rule: "prefer", origin: "observed",
    });
  }

  return kept;
}
```

- [ ] **Step 5: Eseguire il test e verificare che passi**

```bash
npm test -w core -- observed
```

Atteso: PASS, 12 test.

- [ ] **Step 6: Verificare i tipi**

```bash
npm run typecheck
```

Atteso: nessun errore. Se ne compare uno su `origin`, è un punto che elenca la union a mano invece di derivarla da `TermEntry["origin"]`: allineare quel punto, non allargare il cast.

- [ ] **Step 7: Commit**

```bash
git add core/translate/observed.ts core/test/observed.test.ts core/glossary/types.ts
git commit -m "feat(core): guardie e tetto del registro delle rese osservate"
```

---

### Task 2: `mergeTerms` regge un livello più debole

**Files:**
- Modify: `core/translate/terms.ts` (commento di `mergeTerms`)
- Modify: `core/test/terms.test.ts` (blocco `describe("mergeTerms")`)

**Interfaces:**
- Produces: `mergeTerms(weaker: TermEntry[], stronger: TermEntry[]): TermEntry[]` — **firma invariata**.

**Nota per chi implementa:** `mergeTerms` non ha oggi chiamanti di produzione — solo test — e la sua firma a due argomenti significa già «il più debole per primo, l'ultimo vince». Serve un livello più debole, non un terzo parametro: `mergeTerms(observed, approved)` fa già la cosa giusta. Questo task fissa quel significato con dei test e generalizza il commento, senza toccare il corpo.

- [ ] **Step 1: Scrivere i test che falliscono**

In `core/test/terms.test.ts`, aggiungi la fabbrica in testa al file, accanto alle altre:

```ts
const observed = (source: string, target: string): TermEntry =>
  ({ source, target, rule: "prefer", origin: "observed" });
```

e aggiungi al blocco `describe("mergeTerms", ...)` esistente, senza toccare i due test già presenti:

```ts
  it("lets an approved term win over an observed rendering", () => {
    expect(mergeTerms([observed("Shire", "Terra")], [must("Shire", "Contea")]))
      .toEqual([must("Shire", "Contea")]);
  });

  it("keeps an observed rendering nobody decided otherwise", () => {
    expect(mergeTerms([observed("Shire", "Contea")], [dnt("Rivendell")]))
      .toEqual([observed("Shire", "Contea"), dnt("Rivendell")]);
  });
```

- [ ] **Step 2: Eseguire i test e verificare che falliscano**

```bash
export PATH="$HOME/.local/share/fnm/node-versions/v24.18.0/installation/bin:$PATH"
npm test -w core -- terms
```

Atteso: FAIL sulla compilazione, perché `origin: "observed"` non è ancora nella union — a meno che il Task 1 sia già stato eseguito, nel qual caso i due test passano già e il commento dello Step 3 è l'unica modifica. In quel caso salta allo Step 3 e verifica comunque.

- [ ] **Step 3: Generalizzare il commento**

In `core/translate/terms.ts`, sostituisci il commento di `mergeTerms` (non il corpo) con:

```ts
/**
 * The active terminology, weakest first: the last word wins.
 *
 * Whoever decided a term on this book had the book in front of them; whoever
 * wrote the glossary had a genre in mind. On a disagreement the closer view is
 * the better one.
 *
 * The rule generalises past those two. An observed rendering — one a model
 * chose for itself during a run — is weaker than either, because nobody
 * decided it at all: it is here so the rest of the book can agree with a
 * choice already made rather than invent a second one, and it must yield to
 * anyone who actually made a decision.
 */
```

Rinomina i parametri per non mentire sul significato ora che il primo può non essere un glossario:

```ts
export function mergeTerms(weaker: TermEntry[], stronger: TermEntry[]): TermEntry[] {
  const merged = new Map<string, TermEntry>();
  for (const term of weaker) merged.set(term.source, term);
  for (const term of stronger) merged.set(term.source, term);
  return [...merged.values()];
}
```

- [ ] **Step 4: Eseguire i test e verificare che passino**

```bash
npm test -w core -- terms
npm run typecheck
```

Atteso: PASS su tutti i test di `terms`, nessun errore di tipo.

- [ ] **Step 5: Commit**

```bash
git add core/translate/terms.ts core/test/terms.test.ts
git commit -m "feat(core): mergeTerms regge un livello piu' debole degli approvati"
```

---

### Task 3: Il campo `names` nella risposta

**Files:**
- Modify: `core/translate/types.ts` (`ParsedResponse`)
- Modify: `core/translate/schema.ts` (`TRANSLATION_SCHEMA`, `parseSchemaResponse`)
- Modify: `core/translate/wire.ts` (`parseResponse`)
- Modify: `core/test/wire.test.ts`
- Create/Modify: `core/test/schema.test.ts`

**Interfaces:**
- Consumes: `Declaration` da `./observed.ts` (Task 1)
- Produces: `ParsedResponse.names: Declaration[]` — sempre presente, vuoto sotto il contratto a marcatori.

- [ ] **Step 1: Scrivere i test che falliscono**

In `core/test/schema.test.ts` (crealo se non esiste, con gli import in testa) aggiungi:

```ts
import { describe, expect, it } from "vitest";
import { parseSchemaResponse, TRANSLATION_SCHEMA } from "../translate/schema.ts";
import { parseResponse } from "../translate/wire.ts";

describe("TRANSLATION_SCHEMA", () => {
  it("offers names as an optional sibling of units", () => {
    expect(TRANSLATION_SCHEMA.required).toEqual(["units"]);
    expect(TRANSLATION_SCHEMA.properties).toHaveProperty("names");
  });
});

describe("parseSchemaResponse", () => {
  it("reads the declared renderings", () => {
    const parsed = parseSchemaResponse(JSON.stringify({
      units: [{ id: "c1#1", text: "La Contea è verde." }],
      names: [{ source: "Shire", target: "Contea" }],
    }));
    expect(parsed.names).toEqual([{ source: "Shire", target: "Contea" }]);
  });

  it("reports no names when the answer declares none", () => {
    const parsed = parseSchemaResponse(JSON.stringify({
      units: [{ id: "c1#1", text: "La Contea è verde." }],
    }));
    expect(parsed.names).toEqual([]);
  });

  it("drops an entry that is not two strings", () => {
    const parsed = parseSchemaResponse(JSON.stringify({
      units: [{ id: "c1#1", text: "x" }],
      names: [{ source: "Shire" }, { source: "Bree", target: "Brea" }, "Gondor"],
    }));
    expect(parsed.names).toEqual([{ source: "Bree", target: "Brea" }]);
  });

  it("survives names that is not an array", () => {
    const parsed = parseSchemaResponse(JSON.stringify({
      units: [{ id: "c1#1", text: "x" }], names: "Contea",
    }));
    expect(parsed.names).toEqual([]);
  });
});

describe("parseResponse", () => {
  it("declares no names: the marker contract does not ask for them", () => {
    const parsed = parseResponse("UNITS 1\n[u:c1#1]\nLa Contea è verde.\nEND");
    expect(parsed.names).toEqual([]);
  });
});
```

- [ ] **Step 2: Eseguire i test e verificare che falliscano**

```bash
export PATH="$HOME/.local/share/fnm/node-versions/v24.18.0/installation/bin:$PATH"
npm test -w core -- schema
```

Atteso: FAIL, `expected undefined to deeply equal []`.

- [ ] **Step 3: Estendere `ParsedResponse`**

In `core/translate/types.ts`, aggiungi l'import e il campo:

```ts
import type { Declaration } from "./observed.ts";
```

```ts
export interface ParsedResponse {
  /** How many units the answer says it carries; null when it says nothing. */
  declared: number | null;
  lines: ParsedLine[];
  terminated: boolean;
  /**
   * The renderings the answer declared for recurring names.
   *
   * Always present and empty under the marker contract, which is not asked for
   * them: one shape for two contracts, as `declared` already is. The words that
   * ask for a format are the scarcest thing in that prompt, and a second
   * channel would be spent there rather than on the translation.
   */
  names: Declaration[];
}
```

- [ ] **Step 4: Estendere lo schema e il suo parser**

In `core/translate/schema.ts`, dentro `TRANSLATION_SCHEMA.properties`, dopo `units`:

```ts
    names: {
      type: "array",
      description:
        "Recurring proper names this answer rendered: the source form and the"
        + " rendering you chose. Only names that recur; omit the array otherwise.",
      items: {
        type: "object",
        properties: {
          source: { type: "string", description: "The name as it appears in the source." },
          target: { type: "string", description: "The rendering used in the translation." },
        },
        required: ["source", "target"],
        additionalProperties: false,
      },
    },
```

`required` resta `["units"]`: una risposta senza `names` è una risposta valida, e il modello che non ha nomi da dichiarare non deve inventarne.

Aggiungi il lettore e aggiorna i due `return` di errore e quello finale:

```ts
function declaration(value: unknown): Declaration | null {
  if (typeof value !== "object" || value === null) return null;
  const { source, target } = value as { source?: unknown; target?: unknown };
  return typeof source === "string" && typeof target === "string"
    ? { source, target }
    : null;
}
```

In `parseSchemaResponse`, i tre `return` diventano:

```ts
  if (…) return { declared: null, lines: [], terminated: false, names: [] };
```

e quello finale:

```ts
  const declared = (parsed as { names?: unknown })?.names;
  const names = Array.isArray(declared)
    ? declared.map(declaration).filter((name) => name !== null)
    : [];

  const lines = units.map(entry).filter((line) => line !== null);
  return { declared: lines.length, lines, terminated: true, names };
```

Aggiungi l'import di `Declaration` in testa a `schema.ts`:

```ts
import type { Declaration } from "./observed.ts";
```

- [ ] **Step 5: Aggiornare il parser a marcatori**

In `core/translate/wire.ts`, `parseResponse` ha due `return`. Entrambi guadagnano `names: []`:

```ts
  if (header === -1 && first === -1) {
    return { declared: null, lines: [], terminated: false, names: [] };
  }
```

```ts
  return { declared, lines: parsed, terminated: end !== -1, names: [] };
```

- [ ] **Step 6: Eseguire i test e verificare che passino**

```bash
npm test -w core
npm run typecheck
```

Atteso: PASS. Se `typecheck` segnala un altro punto che costruisce un `ParsedResponse` a mano, aggiungi `names: []` anche lì.

- [ ] **Step 7: Commit**

```bash
git add core/translate/types.ts core/translate/schema.ts core/translate/wire.ts core/test/schema.test.ts core/test/wire.test.ts
git commit -m "feat(core): la risposta strutturata puo' dichiarare le rese scelte"
```

---

### Task 4: Le voci osservate si vedono per quello che sono

**Files:**
- Modify: `core/translate/wire.ts` (funzione `preamble`)
- Modify: `core/test/wire.test.ts`

**Interfaces:**
- Consumes: `TermEntry` con `origin: "observed"` (Task 1)
- Produces: nessuna firma nuova; cambia solo il testo che `preamble` emette.

- [ ] **Step 1: Scrivere il test che fallisce**

In `core/test/wire.test.ts`, dentro il blocco che prova `preamble` (o in fondo al file, in un `describe("preamble")` nuovo):

```ts
it("marks an observed rendering as already used, not as a rule", () => {
  const request = {
    units: [unit(1, "The Shire is green.")],
    context: context(),
    terms: [{
      source: "Shire", target: "Contea",
      rule: "prefer" as const, origin: "observed" as const,
    }],
  };
  const lines = preamble(request);
  expect(lines).toContain('- Shire: rendered as "Contea" elsewhere in this book');
  expect(lines.join("\n")).not.toContain("(prefer)");
});

it("still states an approved preference as a rule", () => {
  const request = {
    units: [unit(1, "The Shire is green.")],
    context: context(),
    terms: [{
      source: "Shire", target: "Contea",
      rule: "prefer" as const, origin: "glossary" as const,
    }],
  };
  expect(preamble(request)).toContain('- Shire: render as "Contea" (prefer)');
});
```

Se il file non ha già le fabbriche `unit` e `context`, copiale in testa:

```ts
const unit = (n: number, source: string): TranslationUnit => ({
  id: `c1.xhtml#${n}`, kind: "block", doc: "c1.xhtml", ordinal: n,
  range: [n, n + source.length], source, raw: source, state: "translate",
});

const context = (): ChunkContext => ({
  sourceLanguage: "en", targetLanguage: "it",
  before: [], after: [], interleaved: [],
  chapter: { doc: "c1.xhtml", position: 1, total: 3 },
});
```

- [ ] **Step 2: Eseguire il test e verificare che fallisca**

```bash
export PATH="$HOME/.local/share/fnm/node-versions/v24.18.0/installation/bin:$PATH"
npm test -w core -- wire
```

Atteso: FAIL, il primo test non trova la riga attesa.

- [ ] **Step 3: Scrivere l'implementazione**

In `core/translate/wire.ts`, dentro `preamble`, sostituisci il blocco `if (terms.length > 0)` con:

```ts
  if (terms.length > 0) {
    lines.push("", "Terminology:");
    for (const term of terms) {
      // An observed rendering is not a rule and must not read like one. It is
      // what this book already did somewhere else, offered so the rest of it
      // can agree rather than invent a second answer — and a model that reads
      // it as an instruction will follow it where the sentence pushes the
      // other way, which is the one place it should not.
      if (term.origin === "observed") {
        lines.push(`- ${term.source}: rendered as "${term.target}" elsewhere in this book`);
        continue;
      }
      lines.push(term.rule === "dnt"
        ? `- ${term.source}: leave untranslated (dnt)${term.note === undefined ? "" : ` — ${term.note}`}`
        : `- ${term.source}: render as "${term.target}" (${term.rule})`
          + `${term.note === undefined ? "" : ` — ${term.note}`}`);
    }
  }
```

- [ ] **Step 4: Eseguire i test e verificare che passino**

```bash
npm test -w core -- wire
```

Atteso: PASS. La riga emessa combacia con `width()` in `observed.ts`, che è ciò su cui il tetto in caratteri è calcolato.

- [ ] **Step 5: Commit**

```bash
git add core/translate/wire.ts core/test/wire.test.ts
git commit -m "feat(core): una resa osservata non si presenta come una regola"
```

---

### Task 5: Chi non concorda con il registro definitivo

**Files:**
- Create: `core/translate/reconcile.ts`
- Create: `core/test/reconcile.test.ts`

**Interfaces:**
- Consumes: `ObservedTerm` da `./observed.ts` (Task 1), `TranslationUnit` da `../epub/index.ts`
- Produces: `function disagreeing(input: DisagreementInput): Disagreement[]` con `interface Disagreement { unitId: string; source: string; expected: string }`

- [ ] **Step 1: Scrivere il test che fallisce**

Crea `core/test/reconcile.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { disagreeing } from "../translate/reconcile.ts";
import type { ObservedTerm } from "../translate/observed.ts";
import type { TranslationUnit } from "../epub/index.ts";

const unit = (n: number, source: string): TranslationUnit => ({
  id: `c1.xhtml#${n}`, kind: "block", doc: "c1.xhtml", ordinal: n,
  range: [n, n + source.length], source, raw: source, state: "translate",
});

const seen = (source: string, target: string): ObservedTerm =>
  ({ source, target, unitId: "c1.xhtml#9", occurrences: 12 });

describe("disagreeing", () => {
  it("names a unit whose translation used another rendering", () => {
    expect(disagreeing({
      observed: [seen("Shire", "Contea")],
      units: [unit(1, "The Shire is green.")],
      written: new Map([["c1.xhtml#1", "La Terra è verde."]]),
    })).toEqual([{ unitId: "c1.xhtml#1", source: "Shire", expected: "Contea" }]);
  });

  it("leaves a unit that already agrees", () => {
    expect(disagreeing({
      observed: [seen("Shire", "Contea")],
      units: [unit(1, "The Shire is green.")],
      written: new Map([["c1.xhtml#1", "La Contea è verde."]]),
    })).toEqual([]);
  });

  it("ignores a unit whose source does not carry the term", () => {
    expect(disagreeing({
      observed: [seen("Shire", "Contea")],
      units: [unit(1, "Mordor is dark.")],
      written: new Map([["c1.xhtml#1", "Mordor è buia."]]),
    })).toEqual([]);
  });

  it("ignores a unit that was never written", () => {
    expect(disagreeing({
      observed: [seen("Shire", "Contea")],
      units: [unit(1, "The Shire is green.")],
      written: new Map(),
    })).toEqual([]);
  });

  it("names a unit once even when two terms disagree in it", () => {
    const found = disagreeing({
      observed: [seen("Shire", "Contea"), seen("Bree", "Brea")],
      units: [unit(1, "From the Shire to Bree.")],
      written: new Map([["c1.xhtml#1", "Dalla Terra a Bree-la."]]),
    });
    expect(found.map((one) => one.unitId)).toEqual(["c1.xhtml#1"]);
  });
});
```

- [ ] **Step 2: Eseguire il test e verificare che fallisca**

```bash
export PATH="$HOME/.local/share/fnm/node-versions/v24.18.0/installation/bin:$PATH"
npm test -w core -- reconcile
```

Atteso: FAIL, `Failed to resolve import "../translate/reconcile.ts"`.

- [ ] **Step 3: Scrivere l'implementazione**

Crea `core/translate/reconcile.ts`:

```ts
import { isWork, type TranslationUnit } from "../epub/index.ts";
import type { ObservedTerm } from "./observed.ts";

export interface Disagreement {
  unitId: string;
  /** The term whose rendering disagrees; the first one found, for the report. */
  source: string;
  /** The rendering the registry settled on. */
  expected: string;
}

export interface DisagreementInput {
  /** The registry as it stands at the end of the run. */
  observed: ObservedTerm[];
  units: TranslationUnit[];
  /** Unit id to the translation already stored for it. */
  written: Map<string, string>;
}

/**
 * The units already written that contradict the registry the run settled on.
 *
 * Only the observed renderings, never the merged term set. The project says a
 * glossary `prefer` may legitimately go unmet — "grammar and rhythm push back"
 * — and that `measureAdherence` is a measure, not a gate. Reconciling on every
 * violation would retranslate units for deviations somebody already chose to
 * tolerate, and would turn an instrument built not to be a gate into one.
 *
 * A rendering the system imposed on itself is the opposite case: a disagreement
 * there is nobody's decision, only the order the chunks happened to run in.
 *
 * A unit is named once however many terms disagree in it: the caller
 * retranslates the unit, not the term, and a second entry would buy a second
 * call for the same work.
 */
export function disagreeing(input: DisagreementInput): Disagreement[] {
  const found: Disagreement[] = [];
  const named = new Set<string>();

  for (const unit of input.units) {
    if (!isWork(unit.state)) continue;
    const translation = input.written.get(unit.id);
    if (translation === undefined) continue;

    for (const term of input.observed) {
      if (!unit.source.includes(term.source)) continue;
      if (translation.includes(term.target)) continue;
      if (named.has(unit.id)) break;

      named.add(unit.id);
      found.push({ unitId: unit.id, source: term.source, expected: term.target });
      break;
    }
  }

  return found;
}
```

- [ ] **Step 4: Eseguire i test e verificare che passino**

```bash
npm test -w core -- reconcile
npm run typecheck
```

Atteso: PASS, 5 test.

- [ ] **Step 5: Commit**

```bash
git add core/translate/reconcile.ts core/test/reconcile.test.ts
git commit -m "feat(core): quali unita' contraddicono il registro definitivo"
```

---

### Task 6: La chiave di cache sa se il registro era acceso

**Files:**
- Modify: `core/translate/versions.ts` (`PROMPT_VERSION`, `CacheKeyInput`, `cacheKey`)
- Modify: `core/test/versions.test.ts` (crealo se non esiste)
- Modify: `app/main/run/cache-key.ts` (`projectCacheKey`)
- Modify: `app/test/cache-key.test.ts` (se esiste; altrimenti aggiungi il caso al test dell'app che copre `projectCacheKey`)

**Interfaces:**
- Produces: `CacheKeyInput.registry: boolean`; `projectCacheKey(db, projectId, modelId, reasoning, format, registry, versions?)`

**Perché prima del cablaggio:** l'interruttore deve esistere prima che l'engine lo legga, e `PROMPT_VERSION` deve salire nello stesso momento in cui il prompt cambia — non dopo, o una ripresa riuserebbe lavoro fatto sotto istruzioni diverse.

- [ ] **Step 1: Scrivere i test che falliscono**

In `core/test/versions.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { cacheKey, PROMPT_VERSION, type CacheKeyInput } from "../translate/versions.ts";

const base: CacheKeyInput = {
  sourceSha256: "abc", modelId: "openai/gpt-4o", reasoning: "none",
  format: "schema", sourceLanguage: "en", targetLanguage: "it",
  glossaries: [], registry: false,
};

describe("cacheKey", () => {
  it("separates work made with the registry from work made without it", () => {
    expect(cacheKey(base)).not.toBe(cacheKey({ ...base, registry: true }));
  });

  it("is stable for the same input", () => {
    expect(cacheKey(base)).toBe(cacheKey({ ...base }));
  });
});

describe("PROMPT_VERSION", () => {
  it("is 4: the schema contract gained a channel for declared renderings", () => {
    expect(PROMPT_VERSION).toBe(4);
  });
});
```

- [ ] **Step 2: Eseguire i test e verificare che falliscano**

```bash
export PATH="$HOME/.local/share/fnm/node-versions/v24.18.0/installation/bin:$PATH"
npm test -w core -- versions
```

Atteso: FAIL — `registry` non è nel tipo, e `PROMPT_VERSION` è 3.

- [ ] **Step 3: Alzare la versione e documentare il perché**

In `core/translate/versions.ts`, aggiungi in fondo al commento di `PROMPT_VERSION`, prima della costante:

```
 * 4: la risposta strutturata guadagna un canale opzionale, `names`, con cui il
 * modello dichiara le rese scelte per i nomi ricorrenti, e il preambolo può
 * portare voci osservate marcate come tali. Il lavoro fatto sotto la versione 3
 * non le ha mai viste: riusarlo sotto la 4 significherebbe montare un libro
 * metà vincolato dal registro e metà no, e la riconciliazione non saprebbe
 * distinguere le due metà.
```

E cambia la costante e la regola di manutenzione:

```ts
export const PROMPT_VERSION = 4;
```

Nel commento, dove dice *«Whoever edits `instructions.ts` raises `PROMPT_VERSION` in the same commit»*, aggiungi `schema.ts`:

```
 * Whoever edits `instructions.ts` or `schema.ts` raises `PROMPT_VERSION` in the
 * same commit; whoever edits `plan.ts`'s context window raises
 * `CONTEXT_VERSION`.
```

- [ ] **Step 4: Aggiungere `registry` alla chiave**

In `CacheKeyInput`, dopo `glossaries`:

```ts
  /**
   * Whether the run recorded and reimposed the renderings it chose.
   *
   * It is an input, not a product: the registry itself is derived from the run
   * and cannot be in the key — it would change while the run proceeds and
   * invalidate the work just done. Whether it was switched on is a fact about
   * how the work was commissioned, and work commissioned both ways is
   * different work.
   */
  registry: boolean;
```

E in `cacheKey`, dentro l'oggetto canonico, dopo `glossaries`:

```ts
    registry: input.registry,
```

- [ ] **Step 5: Passare l'interruttore dall'app**

In `app/main/run/cache-key.ts`, `projectCacheKey` guadagna un parametro prima di `versions`:

```ts
export function projectCacheKey(
  db: DatabaseSync,
  projectId: string,
  modelId: string,
  reasoning: string,
  format: "text" | "schema",
  registry: boolean,
  versions: Versions = { prompt: PROMPT_VERSION, context: CONTEXT_VERSION },
): string {
```

e lo inoltra:

```ts
    glossaries: glossaries.map((glossary) => `${glossary.name}@${glossary.version}`),
    registry,
  }, versions);
```

- [ ] **Step 6: Aggiornare i chiamanti**

```bash
grep -rn "projectCacheKey(" --include=*.ts app | grep -v node_modules
```

Ogni chiamata guadagna l'argomento. Finché non esiste un'impostazione utente, passa `true` in produzione e `false` dove un test vuole la chiave di prima. L'impostazione vera è lavoro di interfaccia e non appartiene a questo piano.

- [ ] **Step 7: Eseguire tutto e verificare**

```bash
npm test -w core && npm test -w app && npm run typecheck
```

Atteso: PASS. I test dell'app che fissano una chiave attesa come stringa letterale falliranno: è corretto, la chiave **deve** essere cambiata. Aggiorna il valore atteso leggendolo dall'output del test, non ricalcolandolo a mano.

- [ ] **Step 8: Commit**

```bash
git add core/translate/versions.ts core/test/versions.test.ts app/main/run/cache-key.ts app/test
git commit -m "feat: PROMPT_VERSION 4 e l'interruttore del registro nella chiave"
```

---

### Task 7: La tabella e le due operazioni del port

**Files:**
- Create: `app/main/db/migrations/017-observed-terms.sql`
- Modify: `core/ports.ts` (`ProjectStore`)
- Modify: `app/main/db/store.ts`
- Modify: `core/test/contract/project-store.ts`

**Interfaces:**
- Consumes: `ObservedTerm` da `core/translate/observed.ts` (Task 1)
- Produces:
  - `ProjectStore.observed(cacheKey: string): Promise<ObservedTerm[]>`
  - `ProjectStore.putObserved(cacheKey: string, term: ObservedTerm): Promise<boolean>` — `true` se la voce è stata scritta, `false` se un'altra era già lì per lo stesso `source`.

- [ ] **Step 1: Scrivere la migration**

Crea `app/main/db/migrations/017-observed-terms.sql`:

```sql
-- The renderings a run chose for itself, kept apart from the ones a person
-- approved.
--
-- Not a row in `term`: that table is the list the user reads and decides on,
-- and filling it with a machine's guesses would make it unreadable exactly
-- while asking it to be a list of decisions. These are guesses, they are
-- worth `prefer` at most, and they exist so the rest of the book can agree
-- with a choice already made rather than invent a second one.
--
-- Keyed by `cache_key` for the same reason translations are: a rendering
-- observed under one model, one prompt version or one language pair says
-- nothing about a run under another, and reusing it across that boundary
-- would impose terminology this run never produced.
--
-- `UNIQUE(cache_key, source)` is what decides the race. Two chunks running at
-- once can declare the same name for the first time simultaneously; the first
-- write wins, the loser's declaration is discarded, and its unit becomes a
-- candidate for reconciliation like any other. The winner is never ambiguous:
-- it is the entry the registry actually imposed, which is the one the rest of
-- the book already uses.
CREATE TABLE observed_term (
  cache_key   TEXT NOT NULL,
  source      TEXT NOT NULL,
  target      TEXT NOT NULL,
  -- The unit whose translation first declared it, so the report can say where
  -- a rendering nobody approved entered the book.
  unit_id     TEXT NOT NULL,
  -- How many work units of the book carry the source term, counted when the
  -- declaration was accepted. It orders the block sent to each chunk.
  occurrences INTEGER NOT NULL,
  decided_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (cache_key, source)
);

CREATE INDEX observed_term_by_key ON observed_term(cache_key, occurrences DESC);
```

- [ ] **Step 2: Scrivere il test di contratto che fallisce**

In `core/test/contract/project-store.ts`, aggiungi un blocco accanto a quelli dei termini:

```ts
  describe("observed", () => {
    const term = {
      source: "Shire", target: "Contea", unitId: "c1.xhtml#1", occurrences: 12,
    };

    it("reads back what was written under the same key", async () => {
      const store = await make();
      expect(await store.putObserved("k1", term)).toBe(true);
      expect(await store.observed("k1")).toEqual([term]);
    });

    it("keeps the first writer and refuses the second for the same source", async () => {
      const store = await make();
      expect(await store.putObserved("k1", term)).toBe(true);
      expect(await store.putObserved("k1", { ...term, target: "Terra" })).toBe(false);
      expect(await store.observed("k1")).toEqual([term]);
    });

    it("does not leak across cache keys", async () => {
      const store = await make();
      await store.putObserved("k1", term);
      expect(await store.observed("k2")).toEqual([]);
    });

    it("returns the most frequent first", async () => {
      const store = await make();
      await store.putObserved("k1", { ...term, source: "Bree", occurrences: 3 });
      await store.putObserved("k1", term);
      expect((await store.observed("k1")).map((one) => one.source))
        .toEqual(["Shire", "Bree"]);
    });
  });
```

`make()` è la fabbrica che il file di contratto usa già per gli altri blocchi; riusala com'è.

- [ ] **Step 3: Eseguire i test e verificare che falliscano**

```bash
export PATH="$HOME/.local/share/fnm/node-versions/v24.18.0/installation/bin:$PATH"
npm test -w app
```

Atteso: FAIL, `store.putObserved is not a function`.

- [ ] **Step 4: Dichiarare le operazioni nel port**

In `core/ports.ts`, aggiungi l'import e i due metodi dentro `ProjectStore`, dopo `putTerms`:

```ts
import type { ObservedTerm } from "./translate/observed.ts";
```

```ts
  /** The renderings this run chose for itself, most frequent first. */
  observed(cacheKey: string): Promise<ObservedTerm[]>;
  /**
   * Records a rendering, and says whether it was the first.
   *
   * `false` means another chunk got there first for the same source: the
   * caller's declaration is discarded, and the unit it came from is a
   * candidate for reconciliation. Returning it rather than throwing is what
   * lets two chunks run at once without either of them treating a lost race
   * as a failure.
   */
  putObserved(cacheKey: string, term: ObservedTerm): Promise<boolean>;
```

- [ ] **Step 5: Implementare nello store**

In `app/main/db/store.ts`, accanto ai metodi dei termini:

```ts
  async observed(cacheKey: string): Promise<ObservedTerm[]> {
    const rows = this.db.prepare(`
      SELECT source, target, unit_id AS unitId, occurrences
        FROM observed_term
       WHERE cache_key = ?
       ORDER BY occurrences DESC, source ASC
    `).all(cacheKey) as unknown as ObservedTerm[];
    return rows;
  }

  async putObserved(cacheKey: string, term: ObservedTerm): Promise<boolean> {
    // `OR IGNORE` rather than a read followed by a write: two chunks racing
    // for the same name would both find it absent and both write. The unique
    // key is the only thing that can decide, so it is what decides.
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO observed_term (cache_key, source, target, unit_id, occurrences)
      VALUES (?, ?, ?, ?, ?)
    `).run(cacheKey, term.source, term.target, term.unitId, term.occurrences);
    return result.changes === 1;
  }
```

Aggiungi l'import di `ObservedTerm` in testa al file, con lo stesso stile relativo degli altri import dal core.

- [ ] **Step 6: Eseguire i test e verificare che passino**

```bash
npm test -w app && npm run typecheck
```

Atteso: PASS. Se `typecheck` segnala un'altra implementazione di `ProjectStore` (un fake nei test dell'app o in `app/engine/fake.ts`), aggiungi anche lì i due metodi: `observed` restituisce `[]`, `putObserved` restituisce `true`.

- [ ] **Step 7: Commit**

```bash
git add app/main/db/migrations/017-observed-terms.sql core/ports.ts app/main/db/store.ts core/test/contract/project-store.ts
git commit -m "feat(app): tabella e port per le rese osservate"
```

---

### Task 8: L'engine registra e reimpone

**Files:**
- Modify: `core/translate/engine.ts` (`ChunkOutcome`, `ChunkInput`, `translateChunk`, `translateUnits`)
- Modify: `core/test/engine.test.ts`

**Interfaces:**
- Consumes: `observe`, `observedForChunk`, `ObservedTerm` da `./observed.ts` (Task 1); `mergeTerms` da `./terms.ts` (Task 2); `ParsedResponse.names` (Task 3); `store.observed` / `store.putObserved` (Task 7)
- Produces: `ChunkOutcome.names: Declaration[]` — le dichiarazioni sopravvissute al parsing, non ancora verificate.

- [ ] **Step 1: Scrivere i test che falliscono**

In `core/test/engine.test.ts` (usa il backend finto e lo store finto che il file già costruisce per gli altri test):

```ts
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
```

Se `fakeBackend` non espone `lastPrompt`, aggiungiglielo: registra `call.prompt` a ogni chiamata. Se `fakeStore` non implementa i due metodi nuovi, aggiungili sopra una `Map` in memoria, con la stessa semantica del contratto del Task 7 (la prima scrittura vince).

- [ ] **Step 2: Eseguire i test e verificare che falliscano**

```bash
export PATH="$HOME/.local/share/fnm/node-versions/v24.18.0/installation/bin:$PATH"
npm test -w core -- engine
```

Atteso: FAIL, il primo test trova `[]`.

- [ ] **Step 3: Far uscire i nomi da `validate`**

`translateChunk` non chiama i parser: chiama `validate`, che parsa dentro di sé
(riga 95 di `core/translate/validate.ts`) e restituisce solo `accepted`,
`rejections` e `truncated`. I nomi non escono. Farli uscire da lì è meglio che
parsare due volte la stessa risposta.

In `core/translate/validate.ts`, aggiungi l'import:

```ts
import type { Declaration } from "./observed.ts";
```

e il campo a `Validation`:

```ts
export interface Validation {
  /** Unit id to translated text, for everything that passed all six levels. */
  accepted: Map<string, string>;
  rejections: Rejection[];
  /** The answer stopped because it ran out of output budget. */
  truncated: boolean;
  /**
   * The renderings the answer declared, carried through unjudged.
   *
   * They travel with the validation because this is where the answer was
   * already read: parsing it a second time to reach them would be paying twice
   * for the same string. Unjudged because the six levels are about what a
   * translation must be, and a declared rendering is not a translation — what
   * makes one believable is the book, which this level does not hold.
   */
  names: Declaration[];
}
```

`parsed` esiste prima di ogni `return` della funzione, quindi **ogni** `return`
guadagna `names: parsed.names`. Il ritorno anticipato del livello 1 lo eredita
già corretto: su una risposta senza struttura i due parser restituiscono `[]`.

Cerca ogni punto da aggiornare con:

```bash
grep -n "accepted:" core/translate/validate.ts
```

- [ ] **Step 4: Portare le dichiarazioni fuori da `translateChunk`**

In `core/translate/engine.ts`, aggiungi il campo a `ChunkOutcome`, dopo `lastAnswer`:

```ts
  /**
   * The renderings the answers declared, as they arrived.
   *
   * Unverified on purpose: `translateChunk` does not know the book, and the
   * count of a term across it is what decides whether a declaration is worth
   * keeping. The caller has the units and does the judging.
   */
  names: Declaration[];
```

Aggiungi l'import in testa:

```ts
import { observe, observedForChunk, type Declaration, type ObservedTerm } from "./observed.ts";
import { mergeTerms } from "./terms.ts";
```

(`termsForChunk` è già importato da `./terms.ts`: uniscili in un import solo.)

Dentro `translateChunk`, accanto a `let lastAnswer`:

```ts
  const names: Declaration[] = [];
```

Subito dopo la riga `for (const [unitId, text] of validation.accepted) …`:

```ts
    names.push(...validation.names);
```

E il `return` finale di `translateChunk` guadagna `names`:

```ts
  return {
    translated, fellBack, attempts, tokensIn, tokensOut,
    ...(lastAnswer === undefined ? {} : { lastAnswer }),
    names,
  };
```

- [ ] **Step 5: Leggere il registro prima di ogni chunk**

In `translateUnits`, dentro il worker di `inParallel`, **prima** della chiamata a `translateChunk`:

```ts
    // Read per chunk, never once before the loop: the registry fills up while
    // the run proceeds, and a chunk that started later should see what the
    // ones before it settled. This is the whole mechanism.
    const registry = await input.store.observed(input.cacheKey);
    const chunkTerms = mergeTerms(observedForChunk(registry, chunk.units), terms);

    const outcome = await translateChunk({
      chunk, terms: chunkTerms, backend: input.backend, signal,
      ...(input.log === undefined ? {} : { log }),
    });
```

- [ ] **Step 6: Verificare e scrivere le dichiarazioni**

In `translateUnits`, dopo il ciclo che scrive le traduzioni delle unità e prima di quello che scrive i fallback:

```ts
    // Judged here rather than in `translateChunk`, because the count of a term
    // across the book is what decides, and only this level holds the book.
    // A declaration that loses the race for its source is dropped: the unit it
    // came from will show up in reconciliation like any other.
    for (const declaration of outcome.names) {
      for (const unit of chunk.units) {
        const text = outcome.translated.get(unit.id);
        if (text === undefined) continue;

        const term = observe({
          declaration, unit, translation: text,
          targetLanguage: input.targetLanguage, units: input.units,
        });
        if (term === null) continue;

        const first = await input.store.putObserved(input.cacheKey, term);
        await input.store.event(first
          ? {
              code: "term-observed",
              severity: "info",
              payload: { source: term.source, target: term.target, unitId: term.unitId },
            }
          // Another chunk settled this name first, with a different rendering.
          // Not a defect and not silence either: it is the one case where the
          // book's own evidence disagreed with itself, and `candidates.ts`
          // already treats that as a question for the user rather than a
          // failure. The unit reconciles like any other; the question stays.
          : {
              code: "term-unsettled",
              severity: "warning",
              payload: { source: term.source, proposed: term.target, unitId: term.unitId },
            });
        break;
      }
    }
```

- [ ] **Step 7: Eseguire i test e verificare che passino**

```bash
npm test -w core && npm run typecheck
```

Atteso: PASS. Se un test già esistente costruisce un `ChunkOutcome` a mano, aggiungi `names: []`.

- [ ] **Step 8: Commit**

```bash
git add core/translate/engine.ts core/test/engine.test.ts
git commit -m "feat(core): l'engine registra le rese dichiarate e le reimpone"
```

---

### Task 9: La fase di riconciliazione

**Files:**
- Modify: `app/main/run/orchestrator.ts`
- Modify: `app/main/projects/phases.ts`
- Modify: `app/test/run-runtime.test.ts` (o il test dell'app che copre l'orchestratore)

**Interfaces:**
- Consumes: `disagreeing` da `core/translate/reconcile.ts` (Task 5), `store.observed` (Task 7), `translateUnits` (Task 8)
- Produces: una fase `reconcile` fra `translate` e `compose`.

- [ ] **Step 1: Scrivere il test che fallisce**

Nel test dell'orchestratore:

```ts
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
```

- [ ] **Step 2: Eseguire il test e verificare che fallisca**

```bash
export PATH="$HOME/.local/share/fnm/node-versions/v24.18.0/installation/bin:$PATH"
npm test -w app -- run-runtime
```

Atteso: FAIL, `reconcile is not defined`.

- [ ] **Step 3: Scrivere la fase**

In `app/main/run/orchestrator.ts`:

```ts
export interface ReconcileInput {
  store: ProjectStore;
  cacheKey: string;
  units: TranslationUnit[];
  /** Deletes the stored translations and runs them again; returns what it redid. */
  retranslate: (unitIds: string[]) => Promise<string[]>;
}

/**
 * One pass over the book, once the registry has stopped moving.
 *
 * A causal registry only knows what has already happened: a rendering that
 * settles at chapter 30 leaves chapters 1 to 29 written without it, and that
 * is half the book. This is the point where the whole of it is in view.
 *
 * One round, and only one. The retranslation can declare names of its own —
 * they are recorded, and they do not start a second pass. Without that line
 * the cost is not knowable before the run begins, which is the property that
 * makes it impossible to promise a price.
 */
export async function reconcile(input: ReconcileInput): Promise<string[]> {
  const observed = await input.store.observed(input.cacheKey);
  if (observed.length === 0) return [];

  const held = await input.store.translations(input.cacheKey);
  const written = new Map(
    [...held.values()]
      .filter((stored) => stored.outcome !== "fell-back")
      .map((stored) => [stored.unitId, stored.text] as const),
  );

  const found = disagreeing({ observed, units: input.units, written });
  if (found.length === 0) return [];

  await input.store.event({
    code: "reconciling",
    severity: "info",
    payload: { units: found.length, terms: [...new Set(found.map((one) => one.source))] },
  });

  return input.retranslate(found.map((one) => one.unitId));
}
```

Aggiungi gli import di `disagreeing`, `ProjectStore` e `TranslationUnit` con lo stile già usato nel file.

- [ ] **Step 4: Cablare la fase nel giro della corsa**

Dove l'orchestratore passa da `translate` a `compose`, inserisci `reconcile` fra le due, con `retranslate` che cancella le traduzioni di quelle unità per il `cacheKey` corrente e richiama `translateUnits` con le sole unità da rifare.

`translateUnits` non ha bisogno di sapere che è una riconciliazione: il suo commento dice già che riprendere significa *«working out what is missing rather than remembering where we were»*, e un'unità senza traduzione è un'unità da tradurre.

In `app/main/projects/phases.ts`, aggiungi `reconcile` all'elenco delle fasi fra `translate` e `compose`, seguendo la forma delle voci vicine. Serve perché una fase invisibile che spende è esattamente ciò che il progetto evita altrove.

- [ ] **Step 5: Eseguire i test e verificare che passino**

```bash
npm test -w app && npm run typecheck
```

Atteso: PASS. I test che enumerano le fasi attese vanno aggiornati con la fase nuova.

- [ ] **Step 6: Commit**

```bash
git add app/main/run/orchestrator.ts app/main/projects/phases.ts app/test
git commit -m "feat(app): una fase riconcilia il libro col registro definitivo"
```

---

### Task 10: Il report dichiara quello che il sistema ha deciso da sé

**Files:**
- Modify: `app/main/report/build.ts`
- Modify: `app/shared/dto.ts` (`Report`)
- Modify: `app/test/report.test.ts` (o il test dell'app che copre `buildReport`)

**Interfaces:**
- Consumes: `store.observed` (Task 7), `disagreeing` (Task 5)
- Produces: `Report.observed: { terms: ObservedLine[]; consistency: { checked: number; agreed: number } | null }` con `interface ObservedLine { source: string; target: string; unitId: string; occurrences: number }`

- [ ] **Step 1: Scrivere il test che fallisce**

```ts
it("declares the renderings the run imposed on itself", () => {
  const db = seeded();
  db.prepare(`
    INSERT INTO observed_term (cache_key, source, target, unit_id, occurrences)
    VALUES (?, ?, ?, ?, ?)
  `).run(KEY, "Shire", "Contea", "c1.xhtml#1", 12);

  const report = buildReport(db, PROJECT, RUN);

  expect(report.observed.terms).toEqual([
    { source: "Shire", target: "Contea", unitId: "c1.xhtml#1", occurrences: 12 },
  ]);
});

it("counts how much of the book agreed before reconciliation", () => {
  const db = seeded();
  db.prepare(`
    INSERT INTO observed_term (cache_key, source, target, unit_id, occurrences)
    VALUES (?, ?, ?, ?, ?)
  `).run(KEY, "Shire", "Contea", "c1.xhtml#1", 2);
  // Due unità portano il termine; una sola lo rende come il registro.
  putTranslation(db, "c1.xhtml#1", "La Contea è verde.");
  putTranslation(db, "c1.xhtml#2", "Ritorno alla Terra.");

  expect(buildReport(db, PROJECT, RUN).observed.consistency)
    .toEqual({ checked: 2, agreed: 1 });
});

it("says nothing when the run recorded no renderings", () => {
  expect(buildReport(seeded(), PROJECT, RUN).observed)
    .toEqual({ terms: [], consistency: null });
});
```

Le fabbriche `seeded()`, `putTranslation()` e le costanti `KEY`, `PROJECT`, `RUN` sono quelle che il file di test già usa per gli altri casi di `buildReport`; riusale.

- [ ] **Step 2: Eseguire il test e verificare che fallisca**

```bash
export PATH="$HOME/.local/share/fnm/node-versions/v24.18.0/installation/bin:$PATH"
npm test -w app -- report
```

Atteso: FAIL, `Cannot read properties of undefined (reading 'terms')`.

- [ ] **Step 3: Estendere il DTO**

In `app/shared/dto.ts`, accanto agli altri pezzi di `Report`:

```ts
export interface ObservedLine {
  source: string;
  target: string;
  /** The unit whose translation first declared it. */
  unitId: string;
  occurrences: number;
}

export interface ObservedSummary {
  terms: ObservedLine[];
  /**
   * How much of the book agreed with the registry before reconciliation.
   *
   * Measured before, because after it is ~100% by construction. It is the one
   * number that says how big the problem was — and the only way to know
   * whether the mechanism is worth what it costs. `null` when the run recorded
   * nothing, which is not zero agreement but no question asked.
   */
  consistency: { checked: number; agreed: number } | null;
}
```

e dentro `Report`:

```ts
  observed: ObservedSummary;
```

- [ ] **Step 4: Costruirlo**

In `app/main/report/build.ts`, accanto a `adherenceOf`:

```ts
/**
 * What the run decided for itself, and how much of the book followed.
 *
 * `measureAdherence` answers the other half of this question — how far the
 * translation followed terminology a person wrote down — and cannot see a name
 * a model invented in chapter one and forgot by chapter forty. This is that
 * half, and without it the mechanism that fixes the problem would have no
 * instrument that can see it.
 */
function observedOf(
  db: DatabaseSync, projectId: string, cacheKey: string,
): ObservedSummary {
  const terms = db.prepare(`
    SELECT source, target, unit_id AS unitId, occurrences
      FROM observed_term
     WHERE cache_key = ?
     ORDER BY occurrences DESC, source ASC
  `).all(cacheKey) as unknown as ObservedLine[];

  if (terms.length === 0) return { terms: [], consistency: null };

  // Le stesse tabelle e colonne di `adherenceOf`, poche righe sopra, con una
  // differenza deliberata: i fallback sono esclusi. Un'unità caduta sulla
  // sorgente non ha reso il termine in nessun modo, e contarla come disaccordo
  // misurerebbe il fallimento della traduzione invece della consistenza.
  const pairs = db.prepare(`
    SELECT u.source_text, t.text
      FROM unit u JOIN translation t ON t.unit_id = u.id
     WHERE u.project_id = ? AND t.cache_key = ? AND t.outcome != 'fell-back'
  `).all(projectId, cacheKey) as unknown as Array<{
    source_text: string; text: string;
  }>;

  let checked = 0;
  let agreed = 0;
  for (const pair of pairs) {
    for (const term of terms) {
      if (!pair.source_text.includes(term.source)) continue;
      checked++;
      if (pair.text.includes(term.target)) agreed++;
    }
  }

  return { terms, consistency: { checked, agreed } };
}
```

Nel `return` di `buildReport`, accanto a `terms: adherenceOf(...)`:

```ts
    observed: observedOf(db, projectId, cacheKey),
```


- [ ] **Step 5: Eseguire i test e verificare che passino**

```bash
npm test -w app && npm run typecheck
```

Atteso: PASS. Il renderer non consuma ancora `observed`: mostrarlo è lavoro di interfaccia e non appartiene a questo piano.

- [ ] **Step 6: Eseguire tutto**

```bash
npm test -w core && npm test -w app && npm run typecheck
```

Atteso: verde su tutto.

- [ ] **Step 7: Commit**

```bash
git add app/main/report/build.ts app/shared/dto.ts app/test
git commit -m "feat(app): il report dichiara le rese auto-imposte e la consistenza"
```

---

## Cosa resta fuori da questo piano

- **La passata sui tempi verbali** (§3 dello spec) ha un piano proprio.
- **L'interruttore del registro nell'interfaccia.** Task 6 lo mette nella chiave e i chiamanti passano `true`; esporlo all'utente è lavoro di interfaccia.
- **La promozione a termine di progetto** (§5 dello spec): una resa osservata che ha retto tutto il libro è un buon candidato per il glossario, ma la superficie che lo chiede merita il proprio giro.
- **Mostrare `observed` nel renderer.** Il dato c'è e il report lo porta; disegnarlo no.

## Ordine e dipendenze

```
1 (observed.ts) ──┬─→ 2 (mergeTerms) ──┐
                  ├─→ 3 (schema names) ─┤
                  ├─→ 4 (preamble) ─────┼─→ 8 (engine) ─→ 9 (fase) ─→ 10 (report)
                  ├─→ 5 (reconcile.ts) ─┤
                  └─→ 7 (tabella+port) ─┘
6 (versioni+chiave) ──────────────────────↗
```

I task da 1 a 7 sono indipendenti fra loro una volta fatto il Task 1, e ognuno lascia l'albero verde. Il Task 8 è il primo che li mette insieme, ed è il punto in cui il meccanismo comincia a funzionare davvero: da lì in poi conviene eseguire in ordine.
