/**
 * The three things a translator settles before the first page.
 *
 * Which past tense tells the story, how the book speaks to whoever reads it,
 * and in what voice. A book goes out in hundreds of separate requests and each
 * used to settle them alone: four translations of one novel narrate a third of
 * their paragraphs in the other tense, and a manual says "tu" on a hundred and
 * fifty pages and "voi" on twenty-eight. No page is wrong, and the book is.
 *
 * So they are settled once, by whoever reads the book or by one question to
 * the model, and every request carries the answer.
 */
export interface BookStyle {
  /** Absent while nobody has decided; empty when there is nothing to decide. */
  past?: string;
  reader?: string;
  tone?: string;
}

export interface StyleChoice {
  value: string;
  /** In the language it is about, where its name needs no translating. */
  label: string;
  told: string;
}

export interface StyleChoices {
  past: StyleChoice[];
  reader: StyleChoice[];
}

const past = (value: string, label: string, forms: string, not: string): StyleChoice =>
  ({ value, label, told: `Narrate past events in the ${label} (${forms}), and do not drift into the ${not}.` });

const reader = (value: string, label: string, what: string, not: string): StyleChoice =>
  ({ value, label, told: `Speak to the reader as "${label}" (${what}) throughout, never as ${not}.` });

/**
 * Where a language leaves the choice open, and between what.
 *
 * Only the ones where two answers are both good and a mixture is not. A
 * language that is not here is asked for a tone and nothing else: a choice it
 * does not have would be an instruction about nothing.
 */
const CHOICES: Record<string, StyleChoices> = {
  it: {
    past: [
      past("remoto", "passato remoto", "\"disse\", \"andò\"", "passato prossimo"),
      past("prossimo", "passato prossimo", "\"ha detto\", \"è andato\"", "passato remoto"),
    ],
    reader: [
      reader("tu", "tu", "one person, informal", "\"voi\" or \"Lei\""),
      reader("voi", "voi", "several people", "\"tu\" or \"Lei\""),
      reader("lei", "Lei", "one person, formal", "\"tu\" or \"voi\""),
    ],
  },
  fr: {
    past: [
      past("simple", "passé simple", "\"il dit\", \"il alla\"", "passé composé"),
      past("compose", "passé composé", "\"il a dit\", \"il est allé\"", "passé simple"),
    ],
    reader: [
      reader("tu", "tu", "one person, informal", "\"vous\""),
      reader("vous", "vous", "formal, or several people", "\"tu\""),
    ],
  },
  de: {
    past: [
      past("praeteritum", "Präteritum", "\"er sagte\", \"er ging\"", "Perfekt"),
      past("perfekt", "Perfekt", "\"er hat gesagt\", \"er ist gegangen\"", "Präteritum"),
    ],
    reader: [
      reader("du", "du", "one person, informal", "\"Sie\" or \"ihr\""),
      reader("sie", "Sie", "formal", "\"du\" or \"ihr\""),
      reader("ihr", "ihr", "several people, informal", "\"du\" or \"Sie\""),
    ],
  },
  es: {
    past: [],
    reader: [
      reader("tu", "tú", "one person, informal", "\"usted\""),
      reader("usted", "usted", "one person, formal", "\"tú\""),
    ],
  },
  pt: {
    past: [],
    reader: [
      reader("voce", "você", "the third person", "\"tu\""),
      reader("tu", "tu", "the second person", "\"você\""),
    ],
  },
  nl: {
    past: [],
    reader: [
      reader("je", "je", "informal", "\"u\""),
      reader("u", "u", "formal", "\"je\""),
    ],
  },
  ru: {
    past: [],
    reader: [
      reader("ty", "ты", "one person, informal", "\"вы\""),
      reader("vy", "вы", "formal, or several people", "\"ты\""),
    ],
  },
};

const NO_CHOICES: StyleChoices = { past: [], reader: [] };
/** A tone is a line, not a page: it travels with every request of the book. */
export const TONE_MAX = 160;
const FIELDS = ["past", "reader", "tone"] as const;
export type StyleField = (typeof FIELDS)[number];

export function styleChoices(targetLanguage: string): StyleChoices {
  return CHOICES[targetLanguage.split("-")[0]!.toLowerCase()] ?? NO_CHOICES;
}

/** What is still open for a book going into this language. */
export function undecided(style: BookStyle, targetLanguage: string): StyleField[] {
  const choices = styleChoices(targetLanguage);
  return FIELDS.filter((field) => style[field] === undefined
    && (field === "tone" || choices[field].length > 0));
}

/** What was settled, by the names it goes by, for whoever reads it on a screen. */
export function styleLabels(style: BookStyle, targetLanguage: string): string[] {
  const choices = styleChoices(targetLanguage);
  return [
    choices.past.find((choice) => choice.value === style.past)?.label,
    choices.reader.find((choice) => choice.value === style.reader)?.label,
    style.tone,
  ].filter((label) => label !== undefined && label !== "") as string[];
}

/** A style somebody typed, reduced to what can be told: known choices, and a tone of one line. */
export function cleanStyle(style: BookStyle, targetLanguage: string): BookStyle {
  const choices = styleChoices(targetLanguage);
  const clean: BookStyle = {};
  for (const field of ["past", "reader"] as const) {
    const value = style[field];
    if (value === "" || choices[field].some((choice) => choice.value === value)) clean[field] = value!;
  }
  if (typeof style.tone === "string") {
    clean.tone = style.tone.replace(/\s+/g, " ").trim().slice(0, TONE_MAX);
  }
  return clean;
}

/** The style as every request carries it: nothing, when there is nothing settled. */
export function styleLines(style: BookStyle | undefined, targetLanguage: string): string[] {
  if (style === undefined) return [];
  const choices = styleChoices(targetLanguage);
  const narration = choices.past.find((choice) => choice.value === style.past);
  const address = choices.reader.find((choice) => choice.value === style.reader);
  const tone = style.tone?.trim() ?? "";

  const lines: string[] = [];
  if (narration !== undefined) {
    lines.push(`- ${narration.told} What the author tells in the present stays in the present,`
      + " and dialogue and quotations keep the tense that is natural to them.");
  }
  if (address !== undefined) {
    lines.push(`- ${address.told} This is about the reader:`
      + " how characters speak to each other follows from who they are.");
  }
  if (tone !== "") lines.push(`- The tone of the book: ${tone}.`);
  return lines.length === 0 ? []
    : ["The style of this book, settled once so that all its parts agree:", ...lines];
}
