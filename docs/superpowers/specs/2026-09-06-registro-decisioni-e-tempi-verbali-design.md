# Registro delle decisioni e controllo dei tempi verbali — design

**Data:** 2026-09-06
**Stato:** approvato in brainstorming, da tradurre in piano di implementazione

## Contesto

I chunk vengono tradotti indipendentemente e in parallelo — `inParallel(chunks,
concurrency ?? 2, …)` in `core/translate/engine.ts`. È la scelta che rende una
corsa veloce e ripartibile, e non si tocca. Ma ha un costo che il libro
consegnato porta e che nessuna misura attuale vede: **due chunk che incontrano
lo stesso nome lo decidono ciascuno per conto proprio.**

Il progetto ha già una pipeline terminologica, ed è buona: `extractCandidates`
propone nomi propri, invenzioni, luoghi, marchi e termini tecnici, con regola e
resa, conteggio delle occorrenze, controllo di script e domande aperte
all'utente. Ma gira **prima** della traduzione e su **campioni**:
`sampleBlocks(units, 3)` prende tre passaggi da ~2.000 caratteri, cioè sotto
l'1% di un romanzo. Un nome che compare per la prima volta al capitolo 30 non è
mai stato proposto, non è mai stato approvato, e ogni chunk che lo incontra lo
decide da capo.

Il documento è scritto in italiano perché in italiano è avvenuta la
progettazione. Codice e commenti sono in inglese.

### Qualità e consistenza non sono la stessa cosa

La distinzione regge tutto il resto del documento. **Qualità** è una misura
locale: quanto bene questa unità rende quella sorgente. **Consistenza** è una
misura globale, e vive nella relazione fra unità distanti: lo stesso termine,
reso allo stesso modo tutte le volte.

Sono ortogonali. Un libro può avere ogni paragrafo eccellente e chiamare lo
stesso personaggio in tre modi diversi: ciascuno dei tre, preso da solo, è una
resa fedele e scorrevole del proprio paragrafo. Il lettore incontra un libro che
ha perso il filo del proprio mondo.

L'evidenza dice anche che i due si scambiano. Dare al modello la prosa
precedente vicina lo aiuta a scrivere meglio il paragrafo corrente e lo porta a
fare eco al vicinato invece che al libro — qualità su, consistenza giù. Dare un
registro delle decisioni lo vincola alla scelta di prima, a volte contro quello
che la frase corrente vorrebbe — consistenza su, qualità leggermente giù. Questo
design sceglie deliberatamente la seconda, e per una ragione strutturale: la
prima richiederebbe di tradurre in sequenza, cioè di rinunciare a `inParallel`.

### Cosa oggi non si vede

`measureAdherence` misura l'aderenza ai termini che qualcuno ha scritto in
anticipo. Non può vedere un nome che il modello ha inventato al capitolo 1 e
dimenticato al capitolo 40. **Non esiste oggi uno strumento che rilevi il
problema che questo lavoro esiste per risolvere**, e §5 lo aggiunge — non come
contorno, ma perché una feature tarata su una misura che non c'è è una feature
che nessuno può giudicare.

## Obiettivi

- Le rese che il modello sceglie durante la corsa vengono registrate e reimposte
  quando lo stesso termine ricompare, senza chiamate LLM aggiuntive.
- Quello che è stato scritto prima che una resa si stabilizzasse viene
  riconciliato a fine corsa, a costo limitato e preventivabile.
- L'anteriorità temporale persa in traduzione viene rilevata a macchina e
  corretta solo dove il rilievo regge a una verifica.
- Tutto ciò che il sistema decide da sé viene dichiarato: nessuna terminologia
  auto-imposta resta invisibile a chi legge il report.

## Non obiettivi

- **Portare avanti la prosa tradotta precedente.** Alzerebbe la qualità locale e
  abbasserebbe la consistenza, e costringerebbe la traduzione a essere
  sequenziale.
- **Il registro narrativo come decisione di libro** (passato remoto contro
  prossimo). Valutato e lasciato fuori.
  *Riaperto a dicembre 2026:* quattro traduzioni vere dello stesso romanzo
  raccontano un terzo dei paragrafi nell'altro tempo. Ora si decide una volta
  per libro, insieme al modo di rivolgersi al lettore e al tono (`style.ts`). Il
  controllo di §3 resta quello che è: guarda l'anteriorità, non il tempo scelto.
- **Estrazione sotto il contratto a marcatori.** Vedi §1.
- **Correttezza dei tempi oltre l'anteriorità.** Aspetto e consecutio non sono
  rilevabili con il segnale che questo design si permette.
- **Riproducibilità fra corse.** Vedi §4: è il prezzo dichiarato.

## §1 — Il registro delle decisioni

### Come si popola

`TRANSLATION_SCHEMA` guadagna un campo opzionale accanto a `units`:

```
names: [{ source, target }]   // i nomi propri che questa risposta ha reso
```

Costa **zero chiamate aggiuntive**: viaggia nella risposta che si sta già
pagando. È la differenza fra questo design e i sistemi di memoria agentica
documentati in letteratura, che pagano componenti LLM ausiliari e spendono lì
la maggior parte del tempo — su un carico come questo, che scrive a ogni chunk
e rilegge una volta sola, quel costo non si ammortizza mai.

`ParsedResponse` guadagna un campo `names`, che il parser a marcatori riempie
sempre vuoto. Una forma sola per due contratti, come già accade per `declared`:
il commento in `schema.ts` dice che due validatori per una domanda sono due
regole per una domanda, e vale anche qui.

### Solo sotto schema, e perché

Il contratto a marcatori **non chiede nulla**. `instructions.ts` porta la
cicatrice: la versione 2 era 1631 caratteri, il 78% protocollo, e su un libro
reale un modello obbedì a ogni regola del formato rispondendo 645 unità su 1686
in un'altra lingua. `PROMPT_VERSION 3` esiste per togliere peso a quel prompt.
Aggiungergli un secondo canale riaprirebbe esattamente quel rischio.

Sotto schema il campo è imposto dal provider invece che sperato, e il degrado è
pulito: su un provider senza structured output non c'è registro, che è il
comportamento di oggi. `cacheKey` tratta già i due contratti come lavoro
diverso — il campo `format` — quindi l'asimmetria non introduce un concetto
nuovo.

### Due guardie prima di scrivere

Entrambe esistono già nel progetto, per lo stesso motivo:

1. **La resa deve comparire davvero.** `target` deve essere contenuto nella
   traduzione dell'unità e `source` nella sua sorgente. Altrimenti è una
   dichiarazione su un fatto che non c'è, e si scarta.
2. **Il controllo di script.** Passa da `foreignScript`, che in `candidates.ts`
   esiste perché senza di lui — commento nel codice — *«that is where the
   ideograms came from»*. Una resa nello script sbagliato che entra nel registro
   viaggia come istruzione in ogni chunk successivo.

### Dove vive

Tabella `observed_term`, chiavata per **`cacheKey`**, con vincolo di unicità su
`(cacheKey, source)`. Una resa osservata sotto un modello non deve vincolare una
corsa sotto un altro: è la stessa regola che governa le traduzioni.

Non entra nella tabella `term`: quella è la lista che l'utente legge e approva,
e riempirla di congetture la renderebbe illeggibile proprio mentre le si chiede
di essere una lista di decisioni.

### Con che forza

Regola `prefer`, **mai `must`**. È la prima ipotesi di una macchina, non la
decisione di qualcuno. `measureAdherence` conta le violazioni di `must` come
difetti, e una congettura non deve poter creare difetti; l'evidenza dice inoltre
che i vincoli degradano la qualità al crescere della densità, e imporre come
obbligatorio ciò che è stato indovinato è il modo più diretto di sprecare quel
budget.

### Chi vince

`mergeTerms` estesa a tre livelli, dal più debole al più forte:

```
osservato  →  glossario  →  termini di progetto
```

La regola che il progetto ha già scelto — *«whoever decided a term on this book
had the book in front of them»* — regge senza modifiche: si aggiunge un livello
sotto, non se ne riscrive uno.

### Selezione, tetto, collocazione

`termsForChunk` va bene com'è: filtra per contenimento, e un termine che non può
scattare è una distrazione con un prezzo.

In più un **tetto sugli osservati per chunk**, con precedenza agli approvati e
ordinamento per occorrenze nel libro. La lezione di `PROMPT_VERSION 3` è che il
lavoro va detto vicino alle estremità del prompt: quaranta righe di terminologia
congetturale spingono le unità in mezzo, dove il modello legge peggio.

Nel prompt appaiono dentro il blocco `Terminology:` esistente, **marcati per
quello che sono** — una resa già usata altrove nel libro, non una regola dettata
da qualcuno. La distinzione conta perché cambia cosa il modello deve fare quando
la grammatica della frase corrente spinge in un'altra direzione.

### I valori di partenza

Il vincolo non è un conteggio, è il budget di caratteri che il codice dichiara
già: `SCAFFOLDING_CHARS = 2000` in `plan.ts` copre **tutto** il preambolo —
capitolo, descrizione, riassunto, terminologia, e le finestre `before`, `after`
e `interleaved`, che con `contextWindow = 2` sono già quattro unità di prosa. La
terminologia compete con quelle, non con il vuoto.

Il progetto ragiona in caratteri ovunque (`DEFAULT_MAX_CHARS`, `MIN_CHARS`,
`MAX_CHARS_PER_SAMPLE`), quindi il tetto lo fa anche qui:

```
OBSERVED_MAX_CHARS = 400   // il blocco osservato, dopo che gli approvati
                           // hanno preso quello che serve loro
OBSERVED_MAX_TERMS = 6     // guardia secondaria: una voce prolissa non
                           // deve poter essere l'intero blocco
OBSERVED_MIN_OCCURRENCES = 2
```

**400 caratteri** sono circa otto righe nel formato di `preamble()`, cioè un
quinto dello scaffolding: abbastanza perché il meccanismo faccia qualcosa,
poco perché non sposti le unità verso il centro del prompt. La lezione di
`PROMPT_VERSION 3` vale a maggior ragione qui, perché una resa osservata è per
costruzione **meno preziosa di una approvata**: è la congettura di una macchina,
e caricarne dieci davanti al lavoro per risolvere una consistenza che ne
riguarda forse due è uno scambio cattivo.

**Ordinate per occorrenze nel libro, decrescenti.** Un nome che compare ottanta
volte conta più di uno che compare tre volte, e la coda di una lista lunga è
anche la parte che i modelli omettono per prima — quindi tagliarla costa poco
proprio dove costa meno.

**Sotto le due occorrenze non si registra affatto.** Un termine che compare una
volta sola non può essere incoerente con niente: non c'è un secondo posto in cui
renderlo diversamente. Registrarlo spenderebbe budget su un rischio che non
esiste. Il conteggio è a portata di mano — `extractCandidates` lo calcola già
scorrendo le unità di lavoro, e durante una corsa le unità sono in memoria.

**Le voci osservate non portano `note`.** Il campo esiste perché un umano possa
spiegare quale senso di una parola la regola riguarda; una congettura non ha
niente da spiegare, e una nota costerebbe più caratteri della voce stessa.

Tutti e tre i numeri sono un punto di partenza da correggere su un libro vero,
e §5 dà lo strumento per farlo: se la consistenza pre-riconciliazione resta
bassa con il tetto pieno, il tetto è troppo stretto; se resta alta con il tetto
mai raggiunto, è largo abbastanza.

### Nota sull'ordine nel prompt

La parte mutabile di un prompt collocata in testa invalida il prefisso in cache
a ogni chiamata, con penalità di latenza misurate fino a due ordini di
grandezza. Oggi non ci riguarda: l'intero payload è mutabile per chunk, e la
sola parte stabile è il messaggio di sistema. Se in futuro si volesse mettere in
cache un prefisso del payload, la terminologia — che cambia a ogni chunk —
andrebbe spostata in coda. Annotato, non fatto.

## §2 — La riconciliazione finale

Un registro causale sa solo quello che è già successo. Se una resa si stabilizza
al capitolo 30, i capitoli 1-29 sono già stati scritti senza — e quella è metà
del libro. La memoria in avanti non cattura le incoerenze fra la prima e la
seconda metà; serve un punto in cui si guarda il libro intero.

La sezione è corta perché il lavoro è quasi tutto ricombinazione.

### Trovare i disaccordi

`measureAdherence` fa già esattamente questo: prende termini e coppie
unità-traduzione e restituisce `violations: {unitId, term, rule}`. Le si dà il
**registro definitivo** e le **traduzioni scritte**, e le violazioni *sono* le
unità da rifare. Nessun rilevatore nuovo.

**Con il solo registro osservato, non con l'insieme unito.** È una distinzione
che va rispettata: il progetto dice esplicitamente che disattendere un `prefer`
del glossario *«can be the right call — grammar and rhythm push back»*, e che
`measureAdherence` è *«a measure, not a gate»*. Riconciliare su tutte le
violazioni ritradurrebbe unità per scostamenti che qualcuno ha già deciso di
tollerare, e trasformerebbe in gate uno strumento nato per non esserlo.

La riconciliazione riguarda solo le rese che **il sistema stesso ha imposto**:
lì un disaccordo non è una scelta di nessuno, è la conseguenza dell'ordine in
cui i chunk sono girati.

### Rifarle

Si cancellano quelle righe per il `cacheKey` corrente e si richiama la corsa.
L'engine non ha bisogno di sapere che è una riconciliazione: il suo commento
dice già che riprendere significa *«working out what is missing rather than
remembering where we were»*, e un'unità senza traduzione è un'unità da tradurre.
Il registro nel frattempo è completo, quindi il capitolo 1 vede le decisioni del
capitolo 40.

### La corsa fra chunk paralleli

Con concorrenza 2, due chunk possono dichiarare per la prima volta lo stesso
nome insieme. Il vincolo di unicità su `(cacheKey, source)` decide: la prima
scrittura vince, la dichiarazione perdente si scarta, e la sua unità diventa
candidata alla riconciliazione come qualunque altra.

Il bersaglio non è mai ambiguo: è la voce che il registro ha davvero imposto,
cioè quella che il resto del libro già usa. Non si sceglie fra due rese in
astratto — si allinea il libro a quella che ha già vinto.

### Un giro solo

La ritraduzione può dichiarare nomi nuovi. Si registrano, ma **non innescano una
seconda riconciliazione.**

Senza questa riga il costo non è preventivabile prima di partire, ed è la
proprietà che rende impossibile promettere un prezzo. Il beneficio marginale di
un secondo giro è piccolo per costruzione — riguarda solo i nomi comparsi per la
prima volta dentro le unità già riconciliate — e il rischio di cascata è reale.

### I nomi comuni

Un nome comune il modello non lo dichiara: mentre scrive un chunk non vede
nessuna scelta. La si vede solo a libro finito, e lì si conta (`splits.ts`):
quali parole della traduzione vanno con quali parole dell'originale, e quali ne
hanno più di una. Contare trova i candidati ma non li giudica, perché *bank* è
giustamente *riva* qui e *banca* là. Per questo segue una domanda sola, con gli
esempi: una cosa sola, e con quale delle rese già usate, oppure sensi diversi.

La resa scelta entra nel registro segnata come `noun`, e le unità che usano
l'altra si rifanno nello stesso giro dei nomi. Tre limiti:

- si rifanno le unità contate, non tutte quelle che hanno la parola: una frase
  può averla saltata o detta con un pronome;
- non più del 10% del libro. Una parola che non ci sta resta com'è;
- una volta per libro, anche se una pausa cade nel mezzo.

L'esito della domanda va sempre nel registro della corsa (`nouns-asked`): quante
parole chieste, unificate, lasciate diverse, rifiutate o senza risposta, e
l'inizio della risposta quando non si è letta tutta. Senza, un libro in cui il
modello trova giusto tutto è identico a uno in cui non è stato capito.

Se la nuova traduzione non arriva torna quella di prima. Per distinguere un nome
da un verbo servono gli articoli della lingua, quindi si guarda solo fra le
lingue in tabella: inglese, italiano, francese, spagnolo, portoghese, tedesco,
olandese. Misurato solo dall'inglese all'italiano.

### Dove gira

È una fase propria, dopo la traduzione e prima della composizione, così che
`phases.ts` possa mostrarla e una pausa possa cadere fra le due. Fondere la
riconciliazione nella fase di traduzione la renderebbe invisibile proprio
mentre spende.

### Il costo si dichiara

Il report finale elenca quante unità sono state riconciliate, per quali termini
e cosa è costato. È la stessa politica che il codice applica a `unit-fell-back`,
commentata *«Declared, always»*: una cosa che il sistema fa da sé e che il
lettore del libro non può dedurre va scritta da qualche parte.

## §3 — Il controllo dei tempi verbali

Gira **dopo** la riconciliazione di §2, sul testo definitivo: la riconciliazione
ritraduce unità, e controllarle prima sarebbe controllare testo che sta per
cambiare.

### L'unità di analisi è il paragrafo

Non esiste un tempo verbale dominante di libro da imporre. Un paragrafo
narrativo mescola per necessità — remoto per la spina dorsale, imperfetto per lo
sfondo, trapassato per l'anteriorità, presente nel discorso diretto — e un
rilevatore che cercasse la forma prevalente segnalerebbe come anomalia ogni
imperfetto di un libro al passato remoto.

Quello che si controlla è se **l'architettura temporale della sorgente è
sopravvissuta nella traduzione**, unità per unità.

### Cosa rileva

Una relazione sola: **l'anteriorità**. Un `past perfect` nella sorgente (`had` +
participio) è una relazione temporale esplicita e contabile; il trapassato
prossimo italiano, il *plus-que-parfait*, il *pluscuamperfecto* e il
*Plusquamperfekt* sono tutti ausiliare più participio, cioè raggiungibili senza
morfologia completa.

La regola è deliberatamente grossolana: *la sorgente ha almeno un marcatore di
anteriorità e la traduzione nessuno.* Non allinea, non conta le occorrenze una a
una: chiede se la relazione è sopravvissuta.

### Dove tace

Su russo e polacco l'anteriorità è aspettuale, non costruita con un ausiliare.
Il rilevatore **dichiara le coppie linguistiche che serve e sulle altre non
segnala nulla.**

Il silenzio è la risposta corretta. Un gate mal calibrato non è neutro: in
un'ablazione a tre bracci, un gate a confidenza ingenua è risultato *peggiore
del non averlo* e insieme più lento del gate buono, perché scala i casi
sbagliati. Segnalare rumore su una lingua che il rilevatore non sa leggere
significherebbe pagare riscritture su unità sane.

### Il difetto, dichiarato

Il rilevatore ha **falsi positivi** — l'italiano può rendere l'anteriorità con
«dopo che» più il remoto, o con un gerundio — e **falsi negativi**, quando di
due trapassati ne sopravvive uno solo. È un segnale utile, non una verità.

Va detto perché tutto il design di questa sezione regge sull'essere quel
segnale il *criterio esterno* che rende benefico un refinement invece che
degradante, e un criterio esterno onesto va descritto per quello che è.

### Cosa succede a un sospetto

Va al modello in batch, raggruppato come i chunk, con la sorgente accanto,
l'anteriorità mancante nominata, e l'istruzione di correggere quella e nient'altro.

### Il filtro di accettazione

La riscrittura si tiene solo se supera **tutto insieme**:

- i sei livelli di `validate.ts`, gli stessi della traduzione — placeholder,
  lingua, source-copying;
- il controllo che l'ha fatta scattare, che ora deve passare;
- l'aderenza terminologica, che non deve essere peggiorata.

Altrimenti si tiene l'originale.

È il punto che separa questo da una riscrittura cieca, e non è una precauzione
generica: la precisione di un critico LLM sugli span di errore in traduzione,
misurata contro annotazioni umane, sta fra il 9% e il 21%, e la
sovra-segnalazione è concentrata proprio sulle categorie di stile. **Il modello
propone, il criterio verificabile dispone** — e i falsi positivi del rilevatore
si scaricano qui, perché una riscrittura di un'unità che stava bene semplicemente
non passa e non viene tenuta.

### Costo

Rilevare è gratis: è una regex sul testo già scritto. Si paga solo per i
sospetti.

## §4 — Chiave di cache, versioni, e cosa si rompe

### L'invariante che salta

Oggi la traduzione di un'unità è funzione dei soli input: sorgente, modello,
istruzioni, glossari. Con un registro che si popola durante la corsa, **la
stessa unità sotto la stessa chiave può uscire diversa a seconda di cosa è
girato prima** — e con concorrenza 2 quell'ordine non è nemmeno deterministico.

### Il registro non entra nella chiave

È *derivato* dalla corsa, non un suo input. Metterlo nella chiave la farebbe
cambiare mentre la corsa procede, invalidando di continuo il lavoro appena
fatto. La chiave resta funzione degli input.

### Il riuso resta legittimo

Una traduzione ripresa dalla cache è stata prodotta sotto *uno* stato del
registro, e può non concordare con quello finale. Ma è esattamente il caso che
§2 ripara: la riconciliazione rifà ciò che contraddice il registro definitivo.

**La cosa che rompe l'invariante è anche la cosa che la richiude.** Senza §2, §1
sarebbe un difetto silenzioso.

### Cosa deve muoversi

- **`PROMPT_VERSION` sale.** Le istruzioni portano un canale terminologico in
  più. Il commento in `versions.ts` dice già che chi tocca `instructions.ts` lo
  alza nello stesso commit; **quella regola va estesa per iscritto anche a
  `schema.ts`**, che è il contratto gemello e oggi non è nominato.
- **Il registro va reso disattivabile, e l'interruttore entra nella chiave.**
  Lavoro prodotto con e senza è lavoro diverso, ed è esattamente il tipo di
  differenza che `cacheKey` esiste per non riusare in silenzio.
- **La passata sui tempi non entra nella chiave.** Non cambia come un'unità è
  stata tradotta: la riscrive dopo. Ma la provenienza va vista — la colonna
  `outcome`, oggi `translated | identical | fell-back`, guadagna **`revised`**.
  Un'unità riscritta non deve essere indistinguibile da una nata così.

### Quello che si perde

Due corse identiche sullo stesso libro oggi differiscono solo per il
campionamento del modello. Dopo, possono differire **sistematicamente**, perché
il registro si popola in un ordine che la concorrenza non fissa.

Entrambe arrivano a un libro coerente con il proprio registro: **la coerenza è
garantita, l'identità fra corse no.** È uno scambio dichiarato — riproducibilità
contro consistenza — e va scritto qui perché questo codice ha un'opinione
esplicita sul non riusare lavoro prodotto sotto regole diverse, e questa feature
muove quel confine.

## §5 — Cosa si misura, e cosa si vede

Il posto esiste: `buildReport` porta già `terms: adherenceOf(...)`, che gira
`measureAdherence` sulle traduzioni scritte. Il registro ci si innesta senza
superficie nuova.

### Il numero che oggi non c'è

`measureAdherence` misura l'aderenza ai termini che *qualcuno ha scritto prima*.
Con il registro si ottiene l'altra metà: per ogni nome che il libro contiene più
volte, quante unità usano la resa stabilita e quante no.

Il valore utile è quello **prima** della riconciliazione — dopo è ~100% per
costruzione. Quel numero risponde alla domanda che ha aperto il lavoro: quanto
era grande il problema davvero. Senza di esso questa feature sarebbe una cura di
cui nessuno può misurare l'effetto, ed è l'errore in cui è caduto un sistema
reale a WMT25, spedito per fiducia nella letteratura perché la sua metrica
singola non era abbastanza sensibile a rilevarne il guadagno.

### Cosa dichiara il report

- **Rese auto-imposte** — termine, resa, dove è stata decisa, quante unità ha
  vincolato. Evento a severità `info`: non è una degradazione, è informazione.
- **Termini non stabiliti** — nomi dichiarati con rese in conflitto. Severità
  `warning`, e la stessa forma delle `open` di `candidates.ts`: una domanda per
  l'utente, non un difetto.
- **Riconciliazione** — unità rifatte, per quali termini, a che costo.
- **Tempi verbali** — coppie servite e coppie su cui il rilevatore tace,
  sospetti trovati, riscritture accettate e **riscritture rifiutate dal filtro**.
  L'ultimo numero è diagnostico: un tasso di rifiuto alto dice che il rilevatore
  è rumoroso, ed è l'unico modo per accorgersene.

### Il giro si chiude

Una resa osservata che ha retto per tutto il libro è un buon candidato per il
glossario vero. La UI dei termini ha già `pending | approved | rejected`:
offrire **promuovi a termine di progetto** trasforma una congettura di questa
corsa in un `must` approvato della prossima. La macchina impara, ma solo
passando dall'utente — che è la posizione che il progetto ha già preso quando ha
scritto che nessuna terminologia non approvata viene applicata.

## Rischi

- **Il rilevatore di anteriorità è grossolano.** Mitigato dal filtro di
  accettazione, che scarica i falsi positivi senza toccare il libro, e misurato
  dal tasso di rifiuto in §5. Se quel tasso è alto, il rilevatore va ristretto
  o spento, non allargato.
- **Il registro può fissare un errore.** Una resa sbagliata decisa presto viene
  imposta al resto del libro e la riconciliazione la propaga all'indietro.
  Mitigato dalla forza `prefer` invece di `must`, dalle due guardie di §1, e dal
  fatto che tutto finisce nel report — ma resta il rischio principale del
  design, e va nominato.
- **La riconciliazione può costare più del previsto** su libri con molti nomi
  che si stabilizzano tardi. Limitata a un giro; il costo va mostrato prima di
  eseguirla se supera una soglia.

## Cosa resta aperto

- I tre valori di partenza del tetto (§1) sono derivati dal budget di
  scaffolding, non misurati. Vanno rivisti sul primo libro vero, con il numero
  di §5 come criterio.
- La promozione a termine di progetto (§5) è descritta ma non progettata: è
  lavoro di interfaccia e merita il proprio giro.
- Il controllo per paragrafo copre l'anteriorità e basta. Aspetto e consecutio
  restano fuori finché non esiste un segnale che li regga.
