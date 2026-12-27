import type { Rendered } from "./misplaced.ts";

/**
 * Paragraphs told in the other past than the one the book settled on.
 *
 * Every request says which tense tells the story, and now and then one answer
 * forgets it: on a real novel, three requests in ninety-three, one of them
 * from its first line to its last. No paragraph of it is wrong, and whoever
 * reads the page turns from one book into another.
 *
 * Like `misplaced`, it is a suspicion: worth asking again for, and never a
 * reason to throw a translation away.
 */

type Told = Pick<Rendered, "id" | "doc" | "text">;

/** How a stretch of the other tense is told from a paragraph that has its reasons. */
interface Stray {
  /** How many paragraphs of it before it is one. */
  least: number;
  /** How many told as they should can stand between two of them. */
  apart: number;
}

interface Pasts {
  /** How many times a text uses each of them. */
  count(text: string): Record<string, number>;
  /** By the tense the book settled on, how the other one is judged. */
  strays: Record<string, Stray>;
}

const set = (words: string): Set<string> => new Set(words.split(" "));

/** Third persons and first ones that no ending gives away, and that are nothing else. */
const REMOTO = set("fu furono fui ebbi ebbe ebbero dissi disse dissero feci fece fecero vidi vide videro venni venne"
  + " vennero volli volle vollero seppi seppe seppero stetti stette stettero diedi diede diedero chiesi chiese"
  + " chiesero risposi rispose risposero scrissi scrisse scrissero lessi lesse tenni tenne tennero bevvi bevve caddi"
  + " cadde caddero conobbi conobbe spinsi spinse spinsero strinsi strinse tolsi tolse tolsero raccolsi raccolse"
  + " scelsi scelse sciolsi sciolse vissi visse ruppi ruppe nacque piacque tacque misi mise misero sorrise sorrisero"
  + " pianse apparve apparvero parve crebbe raggiunsi raggiunse giunsi giunse aggiunse estrassi estrasse trasse smisi"
  + " smise volse rivolse"
  // Regular, but their endings are those of a future too.
  + " entrai entrò mostrai mostrò girai girò tirai tirò sparai sparò respirai respirò mormorai mormorò sussurrai"
  + " sussurrò imparai imparò sembrò");
/** A past here and a participle there: `chiusi la porta`, `occhi chiusi`. */
const EITHER = set("presi prese presero scesi scese scesero corsi corse corsero persi perse chiusi chiuse accesi accese"
  + " spensi spense scossi scosse mossi mosse mossero decisi decise uccisi uccise tesi tese stesi stese appesi appese"
  + " accorsi accorse risi rise risero");
const BEFORE_VERB = set("mi ti si ci vi lo la ne non");
/** The words that end like a past and are not one. */
const NEVER = set("però perciò falò comò così lunedì martedì mercoledì giovedì venerdì mezzodì altresì ormai oramai"
  + " assai giammai semmai invii avvii rinvii");
/** What stands before a noun, where `mortai` and `pendii` are plurals. */
const PLURAL = set("i gli le dei degli delle ai agli dai dagli nei negli sui sugli coi quei questi due tre quattro di"
  + " in con per a tra fra senza molti altri suoi miei tuoi nostri loro e");

const HAVE = set("ho hai ha abbiamo avete hanno");
const BE = set("sono sei è siamo siete");
const SELF = set("mi ti si ci vi");
const BETWEEN = set("non mai già ancora appena sempre solo quasi poi anche più tutto tutti proprio davvero"
  + " semplicemente finalmente subito quindi perfino almeno");
const PARTICIPLE = /(?:[aiu]t|fatt|dett|vist|pres|mess|chiest|rispost|sces|pers|cors|lett|scritt|rimast|chius|apert|acces|spent|spint|strett|volt|tolt|colt|scelt|sciolt|mort|ris|piant|rott|moss|uccis|decis|appes|stes|tes|offert|port|accort|tratt|dipint|giunt|vint|scoss|pars|success|mess|cors|vent|copert|spes|difes|corrett|cott|sospes|spars|emers|espress|discuss|convint|coinvolt|avvolt|assunt|res|divis|esplos|nascost|post)[oaie]$/;
/** The verbs that make their past with `essere`: with any other it is a passive. */
const MOVES = /^(?:andat|venut|arrivat|partit|tornat|uscit|entrat|salit|sces|cadut|mort|nat|rimast|stat|diventat|success|passat|cors|scappat|scivolat|sparit|scompars|appars|sembrat|bastat|volat|saltat|atterrat|finit|cominciat|iniziat|riuscit|cresciut|esplos|scoppiat|sopravvissut)[oaie]$/;

/** An address, a file, a name with something inside it: `platform.openai.com`, `mise-en-place`. */
const WRITTEN_AS_ONE = /[^\s—–]*[\p{L}\p{N}][-./_@\\:]+[\p{L}\p{N}][^\s—–]*|\p{L}+\p{Ll}\p{Lu}\p{L}*|\bmise en place\b/gu;
const SPOKEN = /«[^«»]*»|“[^“”]*”|"[^"]*"/g;
const TOKEN = /[\p{L}\p{M}]+|[.,;:!?…—–]/gu;
const STOP = /^[.,;:!?…—–]$/;

function italian(text: string): Record<string, number> {
  const written = text.replace(/<\/?\d+\/?>/g, "").replace(SPOKEN, " ")
    .replace(WRITTEN_AS_ONE, " ").match(TOKEN) ?? [];
  const words = written.map((word) => word.toLowerCase());
  let remoto = 0;
  let prossimo = 0;

  for (const [at, word] of words.entries()) {
    const before = words[at - 1] ?? ".";
    const opens = STOP.test(before);

    if (HAVE.has(word) || BE.has(word)) {
      let next = at + 1;
      while (next < at + 4 && BETWEEN.has(words[next] ?? "")) next++;
      const verb = words[next] ?? "";
      if (PARTICIPLE.test(verb) && (HAVE.has(word) || SELF.has(before) || MOVES.test(verb))) prossimo++;
      continue;
    }
    // A capital in the middle of a sentence is a name: Forlì, Shanghai.
    if (NEVER.has(word) || (!opens && /^\p{Lu}/u.test(written[at]!))) continue;
    if (EITHER.has(word) ? opens || BEFORE_VERB.has(before)
      : /(?:ai|ii|^feci)$/.test(word) ? !PLURAL.has(before) && (REMOTO.has(word) || /[^r]ai$|ii$/.test(word) && word.length > 4)
      : REMOTO.has(word) || /..[^r]ò$|..ì$|(?:arono|irono|erono|ettero)$/.test(word)) remoto++;
  }
  return { remoto, prossimo };
}

/**
 * The languages where two pasts tell a story, and only the measured ones.
 *
 * The two directions are not alike. Nobody speaks in the passato remoto in a
 * book told in the prossimo, so three paragraphs of it near each other are a
 * slip. Everybody speaks in the prossimo in a book told in the remoto: over
 * five translations of a novel without quotation marks the longest
 * conversation was ten paragraphs, and what is longer is an answer that went
 * its own way.
 */
const PASTS: Record<string, Pasts> = {
  it: {
    count: italian,
    strays: { prossimo: { least: 3, apart: 3 }, remoto: { least: 12, apart: 0 } },
  },
};

/** The paragraphs to doubt, in the order the book is read. */
export function strayed(run: Told[], past: string | undefined, targetLanguage: string): string[] {
  const pasts = PASTS[targetLanguage.split("-")[0]!.toLowerCase()];
  const stray = past === undefined ? undefined : pasts?.strays[past];
  if (pasts === undefined || past === undefined || stray === undefined) return [];

  const found: string[] = [];
  let stretch: string[] = [];
  let since = 0;
  let doc: string | undefined;
  const close = (): void => {
    if (stretch.length >= stray.least) found.push(...stretch);
    stretch = [];
  };

  for (const one of run) {
    if (one.doc !== doc) close();
    doc = one.doc;
    const { [past]: right = 0, ...others } = pasts.count(one.text);
    const wrong = Object.values(others).reduce((total, uses) => total + uses, 0);
    if (wrong > right) {
      stretch.push(one.id);
      since = 0;
    } else if (right > 0 && ++since > stray.apart) {
      close();
    }
  }
  close();
  return found;
}
