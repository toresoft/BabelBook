# Il ragionamento è del libro, e i modelli si cercano — design

**Data:** 2026-09-09
**Stato:** approvato in brainstorming, da tradurre in piano di implementazione

## Contesto

Due difetti indipendenti, uniti qui perché toccano le stesse tre schermate e lo
stesso DTO: chi sceglie un modello e chi sceglie quanto quel modello debba
pensare sono la stessa persona nello stesso momento, e oggi devono farlo in due
posti diversi.

Il documento è scritto in italiano perché in italiano è avvenuta la
progettazione. Codice e commenti sono in inglese.

### Il ragionamento è attaccato al modello

`provider_model.reasoning_level` esiste dalla migrazione 012, che l'ha promosso
da booleano a livello (`off`, `low`, `high`, `max`) dopo che un libro era stato
tradotto col pensiero spento — la sola alternativa che l'applicazione sapeva
esprimere — e il modello, liberato, aveva risposto un'unità su tre in un'altra
lingua. La promozione era giusta. Il posto no.

La scelta si fa in **Impostazioni → Provider**, accanto a un modello scelto lì
per la sola ragione che serviva un bersaglio al bottone Verifica
(`providers.html:56-70`). Da lì governa **tutti** i progetti che usano quel
modello. Chi traduce un saggio tecnico e un romanzo con lo stesso modello non
può volere `max` per uno e `off` per l'altro: deve scegliere una volta per
entrambi, in una schermata che parla di endpoint e di chiavi API, lontana dai
due libri di cui sta in realtà decidendo.

Il livello entra nella **chiave di cache** (`runtime.ts:449` →
`projectCacheKey`). Cambiarlo in quella schermata rinomina il lavoro di ogni
progetto su quel modello: per questo `providers.ts:546-577` mette un `confirm`
davanti all'interruttore. Il dialogo è una difesa corretta contro un'ampiezza
sbagliata. Tolta l'ampiezza, non serve più.

### La lista dei modelli non si può cercare

Tre `<select>` con un `@for` dentro — `providers.html:44-52`, `new-project.html:90`,
`project-settings.html:16` — nell'ordine in cui l'endpoint ha dichiarato i
modelli, che non è nessun ordine.

Con i provider del catalogo si sopravvive: sono una decina di voci. Con
OpenRouter no. OpenRouter arriva per la rotta `openai-compatible`, i suoi modelli
li scopre `discoverModels` da `/models`, e sono centinaia. Un `<select>` di 412
voci non ordinate è un elenco in cui si scorre finché non ci si arrende. Ed è
esattamente il provider per cui uno sceglie OpenRouter: per avere tutto.

La ricerca in questa applicazione esiste già, ma solo per scegliere un
*provider* dal catalogo — il modale di connessione, con `catalog.search`
(`providers.ts:206`). Il gradino sotto, scegliere un *modello* dentro il
provider, è rimasto un menù a tendina.

## Obiettivi

- Il livello di ragionamento è una proprietà del progetto, scelto dove il
  progetto sceglie provider e modello, e non governa nessun altro libro.
- La migrazione non muove nessuna chiave di cache: nessun libro già tradotto si
  ritrova il lavoro rinominato.
- I modelli si filtrano scrivendo, per nome e per id, e si presentano ordinati
  per nome — nei tre punti in cui si sceglie un modello, con un solo componente.

## Non obiettivi

- **Nessun default globale né per modello.** Un modello non ha più un'opinione
  sul ragionamento; nemmeno le Impostazioni ne hanno una. Il default dei
  progetti nuovi è `off`, che è già il default di oggi.
- **Nessun dialogo di conferma** quando il livello cambia su un progetto che ha
  già tradotto. Un avviso fisso accanto al controllo, e basta (§1.5).
- **Nessuna ricerca lato main.** Il renderer ha già in mano ogni modello (§2.2).
- **La preselezione del modello non cambia** (§2.4).
- Nessuna dipendenza nuova, nessun canale IPC nuovo.

---

## §1 — Il ragionamento diventa un fatto del libro

### 1.1 La migrazione, in due mosse

`018-project-reasoning.sql`.

```sql
ALTER TABLE project ADD COLUMN reasoning_level TEXT NOT NULL DEFAULT 'off'
  CHECK (reasoning_level IN ('off', 'low', 'high', 'max'));

UPDATE project SET reasoning_level = coalesce((
  SELECT pm.reasoning_level FROM provider_model pm
   WHERE pm.provider_id = project.provider_id AND pm.model_id = project.model_id
), 'off');
```

Il `coalesce` non è pigrizia, ed è il punto su cui poggia l'obiettivo «nessuna
chiave si muove». Oggi `reasoningOf` risolve NULL a `"off"` e **quel valore** è
già dentro ogni chiave di cache calcolata finora. Scrivere `'off'` dove la
colonna taceva conserva l'identità del lavoro esattamente com'era.

Poi `provider_model` perde la colonna. Non con `DROP COLUMN`: SQLite rifiuta di
togliere una colonna che compare in un `CHECK`, e questa ce l'ha. Serve il
pattern tabella-nuova / copia / drop / rename, che la 012 usa già — la si può
leggere come modello, al contrario.

### 1.2 Sparisce «non scelto»

La 011 difendeva la distinzione fra NULL e `off`: erano fatti diversi, perché un
modello poteva ereditare il default della rotta e «non scelto» significava
«lascia fare al provider». Su un progetto non c'è più niente da cui ereditare.
Una colonna nullable il cui NULL significa `'off'` sarebbe solo un secondo nome
per la stessa cosa, e una distinzione che non distingue niente è il posto in cui
il prossimo lettore cerca un significato che non c'è. `NOT NULL DEFAULT 'off'`.

### 1.3 Un livello che sopravvive al modello

Oggi cambiare modello cambia anche il ragionamento, perché gli apparteneva.
Domani il livello resta al progetto — e un progetto a `high` può finire su un
modello che non ragiona affatto.

**Il livello effettivo si risolve a `off` quando il modello scelto non dichiara
`capabilities.reasoning`**, ed è quello che entra nella chiave. Altrimenti due
progetti identici, uno passato per un modello pensante e tornato indietro,
avrebbero chiavi diverse per una parola che nessuno ha mai spedito da nessuna
parte. È il modo in cui un'impostazione comincia a mentire: dichiara una cosa
che non è successa e la scrive nell'identità del lavoro.

Il livello scritto in tabella non viene toccato dal cambio di modello: se il
progetto torna su un modello pensante, ritrova quello che aveva chiesto. Si
risolve alla lettura, non alla scrittura.

### 1.4 Dove vive, e cosa resta dov'è

Il **livello** diventa dei progetti: `app/main/projects/reasoning.ts`, con
`reasoningOf(db, projectId)` che applica la regola di 1.3 — è l'unico posto che
legge insieme il livello del progetto e le capability del modello.

La **traduzione in opzioni SDK** resta dei provider: `reasoningOptions` e
`resolveProviderOptions` in `providers/store.ts` non si toccano. Il confine è
quello giusto: il livello è una scelta sul libro, il dialetto per dirlo — che
`thinking` sia un oggetto per Anthropic e `reasoningEffort` una stringa per
OpenAI — è del provider e non lo diventa mai del progetto.

I due punti di lettura cambiano solo il soggetto della domanda:

- `runtime.ts:449`, che oggi chiede `reasoningOf(db, provider_id, model_id)` e
  passa il risultato a `projectCacheKey`;
- `main.ts:383`, dentro `backendSpec`, dove il livello entra in
  `resolveProviderOptions`.

Entrambi hanno già il `projectId` in mano.

### 1.5 Le interfacce

- `ProviderModel.reasoningLevel` esce da `shared/dto.ts` — e con esso la
  colonna nella `SELECT` di `modelsOf`, il campo in `writeModels`, e la riga in
  `catalog/enrich.ts:27`.
- `ProjectDetail` guadagna `reasoningLevel: ReasoningLevel`.
- `CreateProjectRequest` e `UpdateProjectRequest` lo accettano come campo
  opzionale, esattamente come `autoAcceptTerms`: in una patch, assente significa
  «lascialo com'è».
- Il canale `provider.setReasoning` sparisce, da `channels.ts` (definizione ed
  elenco) e da `ipc.ts:590`. Il livello viaggia con il resto delle impostazioni
  del progetto: **nessun canale nuovo**.

### 1.6 Le schermate

Il controllo compare in `new-project.html` e in `project-settings.html`, accanto
al modello, e **solo se il modello scelto dichiara `capabilities.reasoning`** —
la stessa regola che `canReason()` applica oggi, spostata di schermata. Un
modello che non dichiara niente non è un sì: un'incognita non è un permesso.

Sotto il controllo, l'avviso fisso: cambiare il ragionamento rinomina il lavoro,
e le unità già tradotte smettono di contare. Nessun dialogo interrompe. È una
scelta deliberata contro il `confirm` di oggi, e regge perché l'ampiezza è
cambiata: quel dialogo difendeva *tutti* i progetti su un modello da una
schermata che non ne nominava nessuno. Qui il libro è quello che si ha davanti,
il costo è solo il suo, e la frase è in vista prima che il click avvenga invece
che dopo.

Da `providers.html` esce il blocco `reasoning-*`; da `providers.ts` escono
`canReason`, `reasoningOf`, `setReasoning` e il loro `confirm`. Il `<select>` di
Verifica resta: serve ancora un bersaglio al bottone.

---

## §2 — La lista dei modelli si cerca e si ordina

### 2.1 Un componente solo

`bb-model-picker`, in `app/renderer/src/app/core/model-picker.{ts,html,css}`.
`core/` è dove vive quel che più di una schermata usa — `i18n`, `ipc.service`,
`languages`, `durations`; `bb-detail` sta in `project/` perché lo usa solo il
progetto.

Firma nell'idioma del repo (standalone, `OnPush`, template e stile in file
separati):

```ts
readonly models = input.required<ProviderModel[]>();
readonly modelId = input<string | null>(null);
readonly chosen = output<string>();
```

Niente `ControlValueAccessor`. Le tre schermate lavorano già con signal e
handler espliciti; un CVA porterebbe dentro una macchina di forms che questo
progetto non usa da nessuna parte, per far funzionare un `[ngModel]` che nessuno
ha chiesto.

### 2.2 Il filtro vive nel renderer

`providers.list` consegna già ogni modello dentro `Provider.models` — è così che
`new-project.ts:58` legge i prezzi per la stima, senza chiedere niente a
nessuno. Chiedere al main di cercare dentro una lista che il renderer ha in mano
sarebbe un giro di IPC per riottenere quel che si ha già, con in più una
latenza che rende scattoso quel che deve rispondere a ogni tasto.

Il match: sottostringa, senza maiuscole, con i token della query in AND, su
**nome e id**. L'AND fa sì che `claude sonn` e `sonnet claude` trovino le stesse
righe. L'id serve perché su OpenRouter è quello che la gente digita:
`anthropic/claude-sonnet-4.5` è il nome vero di quel modello per chi lo cerca.

### 2.3 L'ordine per nome è del componente, non del SQL

Un `computed()` ordina per `displayName` con `localeCompare`, ricadendo sull'id
quando il nome manca.

`modelsOf` continua a ordinare per `rowid`, cioè nell'ordine in cui l'endpoint
ha dichiarato i modelli. Non è un difetto da correggere: è un fatto
sull'endpoint, e l'unico posto che lo conserva. L'ordinamento è una questione di
presentazione, e sta dove si presenta.

### 2.4 Quel che la preselezione continua a fare

`new-project.ts:87` preseleziona `models[0]`, cioè **il primo che il provider
dichiara**, e resta così. Conseguenza da dire ad alta voce: la voce
preselezionata non sarà in cima alla lista ordinata.

Si potrebbe allineare le due cose, e non lo si fa: la preselezione esiste perché
la schermata possa aprirsi con una scelta valida invece che con un vuoto, non
per raccomandare un modello. Farla diventare «il primo dell'alfabeto» le
darebbe un significato che non ha e cambierebbe, per tutti, un comportamento
che nessuno ha chiesto di cambiare.

### 2.5 Il campo è una vista della scelta

Chiuso, mostra il nome del modello scelto. Digitare apre la lista. Esc e il blur
rimettono il nome scelto **senza scegliere niente**: non è un campo di testo di
cui si possa lasciare a metà il contenuto, e un campo che resta con dentro
`claude sonn` mentre il progetto usa un altro modello è una schermata che dice
il falso.

È la stessa regola che il commento in `providers.html:53-55` difende oggi per
l'interruttore del ragionamento — la casella è una vista di quel che è scritto,
non un modulo.

Frecce per scorrere, Invio per scegliere l'evidenziato, Esc per annullare.
Sull'input `role="combobox"` con `aria-expanded` e `aria-activedescendant`,
sulla lista `role="listbox"` e `role="option"` sulle righe.

### 2.6 Cosa mostra una riga

Nome, id, e i prezzi **quando il catalogo li conosce**. Mai inventati: è la
regola che `estimated()` segue già in `new-project.ts` — dice token finché non
può onestamente dire denaro.

In fondo, «N di M modelli». Con 412 voci è la sola cosa che distingue un filtro
che ha stretto da un endpoint che serve poco, e quando la lista viene vuota è
l'unica riga che spiega perché.

### 2.7 I tre innesti

| Dove | Oggi | Domani |
|---|---|---|
| `new-project.html:90` | `<select data-testid="model">` | `<bb-model-picker>`, stesso testid |
| `project-settings.html:16` | `<select data-testid="edit-model">` | idem, `edit-model` |
| `providers.html:44-52` | `<select data-testid="verify-model-…">` | idem, `verify-model-…` |

I bersagli restano: cambia come si interrogano, non come si chiamano.

---

## §3 — Cosa si prova

- **Migrazione.** Un progetto il cui modello aveva `high` esce con `high`; uno
  il cui modello aveva NULL esce con `off`; e — la prova che conta — la chiave di
  cache calcolata prima e dopo la migrazione è la stessa per entrambi.
- **Livello effettivo.** Un progetto a `max` su un modello senza
  `capabilities.reasoning` risolve `off`, e ritrova `max` quando torna su un
  modello che ragiona.
- **Opzioni SDK.** `resolveProviderOptions` continua a produrre quel che
  produceva, ora a partire dal livello del progetto: i casi esistenti in
  `providers.test.ts` cambiano sorgente, non atteso.
- **Componente.** Ordine per nome; filtro che trova per nome e per id; i token
  in AND; frecce e Invio; il ripristino su Esc e su blur; il conteggio, incluso
  il caso vuoto.
- **Le tre spec esistenti** (`new-project.spec.ts`, `project-settings.spec.ts`,
  `providers.spec.ts`) passano dall'interrogare un `<select>` all'interrogare il
  combobox; `providers.spec.ts` perde i casi del ragionamento, che rinascono
  nelle due schermate di progetto.

## Rischi

- **La migrazione tocca `provider_model` per intero** (tabella nuova, copia,
  rename). La 012 ha già fatto questo giro sulla stessa tabella, quindi la
  strada è battuta; resta che una copia sbagliata perde i modelli configurati, e
  va provata su un database che ne ha.
- **`ReasoningLevel` esce da un DTO che il renderer compila.** Il typecheck
  trova ogni sito, ma solo se si resiste alla tentazione di lasciare il campo
  «per compatibilità»: un campo che nessuno scrive più e che qualcuno legge
  ancora è peggio di uno assente.
- **Il combobox è codice di interfaccia scritto a mano**, con la tastiera e
  l'ARIA a carico nostro. È il prezzo di non aggiungere una dipendenza e di
  poter mostrare prezzo e id in una riga; il rischio è che regredisca in
  silenzio, e per questo la sua spec copre la tastiera e non solo il filtro.

## Cosa resta aperto

- Se un giorno servisse un default per i progetti nuovi diverso da `off`, il
  posto sarà le Impostazioni, non il modello. Oggi non serve.
- Il combobox nasce per i modelli. Se anche l'elenco dei provider crescerà al
  punto da volere una ricerca, va generalizzato allora — con due usi in mano,
  non con uno immaginato adesso.
