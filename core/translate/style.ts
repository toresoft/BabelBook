import { sampleBlocks } from "../analyze/sample.ts";
import type { TranslationUnit } from "../epub/index.ts";
import type { LlmBackend } from "../ports.ts";
import { languageName } from "./instructions.ts";
import {
  styleChoices, TONE_MAX, undecided,
  type BookStyle, type StyleChoice, type StyleChoices, type StyleField,
} from "./style-choices.ts";

const NONE = "none";

export interface StyleInput {
  units: TranslationUnit[];
  /** What is settled already, by the reader or by an earlier start. */
  style: BookStyle;
  sourceLanguage: string;
  targetLanguage: string;
  /** What the reader wrote about the book. */
  description?: string;
  backend: LlmBackend;
  signal?: AbortSignal;
}

function question(field: StyleField, choices: StyleChoices, target: string): { format: string; about: string } {
  const options = (of: StyleChoice[]): string => [...of.map((choice) => choice.value), NONE].join(" | ");
  const named = (of: StyleChoice[]): string => of
    .map((choice) => `${choice.value} is the ${target} "${choice.label}"`).join(", ");
  if (field === "past") {
    return {
      format: `past: ${options(choices.past)}`,
      about: `past: the tense that tells past events. ${named(choices.past)}.`
        + ` ${NONE} if the book does not tell a story in the past.`,
    };
  }
  if (field === "reader") {
    return {
      format: `reader: ${options(choices.reader)}`,
      about: `reader: how the book speaks to whoever is reading it, not how characters speak to each other.`
        + ` ${named(choices.reader)}. ${NONE} if it never speaks to its reader.`,
    };
  }
  return {
    format: `tone: a few words, or ${NONE}`,
    about: `tone: the voice of the author, in at most twelve words, written in ${target}.`,
  };
}

function buildPrompt(input: StyleInput, open: StyleField[]): string {
  const target = languageName(input.targetLanguage);
  const asked = open.map((field) => question(field, styleChoices(input.targetLanguage), target));
  const description = input.description?.trim() ?? "";
  return [
    `A book is about to be translated from ${languageName(input.sourceLanguage)} into ${target},`
      + " in many separate parts that must read as one.",
    "Settle its style once, for all of them, the way its translator would before starting.",
    "",
    ...asked.map((one) => `- ${one.about}`),
    "",
    "Answer in exactly this form and nothing else:",
    "STYLE",
    ...asked.map((one) => one.format),
    "END",
    ...(description === "" ? [] : ["", "What the reader says about this book:", description]),
    ...sampleBlocks(input.units).flatMap((sample, at) => ["", `Passage ${at + 1}:`, "---", ...sample, "---"]),
  ].join("\n");
}

/** What the answer says of one thing, or undefined when it says nothing usable. */
function read(answer: string, field: StyleField, choices: StyleChoices): string | undefined {
  const line = new RegExp(`^[\\s*-]*${field}\\s*:(.*)$`, "im").exec(answer)?.[1];
  if (line === undefined) return undefined;
  const said = line.trim().replace(/^["'“«*]+|["'”».*\s]+$/g, "");
  if (said === "") return undefined;
  if (said.toLowerCase() === NONE) return "";
  if (field === "tone") return said.length > TONE_MAX ? undefined : said;
  return choices[field].find((choice) => choice.value === said.toLowerCase())?.value;
}

/**
 * The style, with whatever was still open settled by one question.
 *
 * What the answer leaves unreadable stays open rather than guessed at: a wrong
 * line here would be repeated in every request of the book.
 */
export async function decideStyle(input: StyleInput): Promise<BookStyle> {
  const open = undecided(input.style, input.targetLanguage);
  if (open.length === 0 || sampleBlocks(input.units).length === 0) return input.style;

  input.signal?.throwIfAborted();
  const result = await input.backend.call({
    prompt: buildPrompt(input, open),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });

  const choices = styleChoices(input.targetLanguage);
  const decided: BookStyle = { ...input.style };
  for (const field of open) {
    const said = read(result.text, field, choices);
    if (said !== undefined) decided[field] = said;
  }
  return decided;
}
