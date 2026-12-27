import { describe, expect, it } from "vitest";
import { misplaced, type Rendered } from "../translate/misplaced.ts";

const at = (n: number, source: string, text: string, doc = "c1.xhtml"): Rendered =>
  ({ id: `${doc}#${n}`, doc, source, text });

const found = (run: Rendered[], from: string | null = "en", to = "it") =>
  Object.fromEntries([...misplaced(run, from, to)].map(([id, why]) => [id.split("#")[1], why]));

const LONG = "A modern backup system should be automatic, comprehensive, versioned, and tested regularly.";
const LUNGO = "Un sistema di backup moderno dovrebbe essere automatico, completo, versionato e verificato spesso.";

describe("a translation of the wrong length", () => {
  it("is one that stops halfway, or carries what belongs to the next paragraph", () => {
    expect(found([at(1, LONG, "Un sistema di backup moderno.")])).toEqual({ 1: "length" });
    expect(found([at(1, LONG, `${LUNGO} ${LUNGO}`.repeat(1) + " E poi ancora.")])).toEqual({ 1: "length" });
    expect(found([at(1, "PDF Generation and Manipulation", `Generazione di PDF\n${LUNGO}`)])).toEqual({ 1: "length" });
  });

  it("is not one that is merely terse, or wordy", () => {
    expect(found([at(1, LONG, LUNGO)])).toEqual({});
    expect(found([
      at(1, "He did not know what he was supposed to do about any of that now.", "Non sapeva proprio che fare, di tutto quello."),
    ])).toEqual({});
  });

  /** Two words may become six; it is a paragraph that may not. */
  it("is not asked of a title or a word", () => {
    expect(found([at(1, "Overview", "Una panoramica generale dell'argomento")])).toEqual({});
    expect(found([at(1, "What this chapter covers", "In breve")])).toEqual({});
  });

  it("does not count the markup", () => {
    const tags = "<0></0><1></1><2></2><3></3><4></4><5></5><6></6><7></7><8></8><9></9>";
    expect(found([at(1, "Get the <0>app</0> on the store now", `${tags}${tags}Scarica l'app dallo store`)])).toEqual({});
  });

  /** A page of Chinese is half as many characters: the measure means nothing there. */
  it("is not judged between scripts that do not spell", () => {
    expect(found([at(1, LONG, "现代备份系统应当自动、全面、有版本管理并定期测试。")], "en", "zh")).toEqual({});
    expect(found([at(1, "现代备份系统应当自动、全面、有版本管理并定期测试。现代备份系统应当自动。", `${LUNGO} ${LUNGO}`)], "zh")).toEqual({});
    expect(found([at(1, LONG, "Un sistema.")], null)).toEqual({});
  });

  it("is not asked of a paragraph that came back as it was", () => {
    expect(found([at(1, LONG, LONG), at(2, LONG, LONG)])).toEqual({});
  });
});

describe("two neighbours that say the same thing", () => {
  it("are where a shifted answer caught up with itself", () => {
    expect(found([
      at(1, "<0>Backup Databases:</0> If self-hosting, schedule regular database dumps.",
        "<0>Segui la regola 3-2-1:</0> conserva 3 copie dei tuoi dati, su 2 supporti."),
      at(2, "<0>Follow the 3-2-1 Rule:</0> Maintain 3 copies of your data, on 2 media.",
        "<0>Segui la regola 3-2-1:</0> mantieni 3 copie dei tuoi dati, su 2 supporti."),
    ])).toEqual({ 1: "twin", 2: "twin" });
  });

  it("are left alone when their originals say the same thing too", () => {
    expect(found([
      at(1, "Click the button to save the first file.", "Fai clic sul pulsante per salvare il primo file."),
      at(2, "Click the button to save the second file.", "Fai clic sul pulsante per salvare il secondo file."),
    ])).toEqual({});
    expect(found([
      at(1, "请打开文件夹中的第一个文件", "Please open the first file in the folder"),
      at(2, "请打开文件夹中的第二个文件", "Please open the second file in the folder"),
    ], "zh", "en")).toEqual({});
  });

  it("are left alone when there is too little of them to tell", () => {
    expect(found([at(1, "Yeah.", "Sì."), at(2, "Of course.", "Sì.")])).toEqual({});
  });

  it("have to be neighbours, in one document", () => {
    const text = "Segui la regola 3-2-1: conserva tre copie dei tuoi dati.";
    expect(found([
      at(1, "If self-hosting, schedule regular dumps of databases.", text),
      at(1, "Follow the 3-2-1 rule: keep three copies of your data.", text, "c2.xhtml"),
    ])).toEqual({});
  });
});

/**
 * One real answer moved twenty-five paragraphs by one place. Most of them had a
 * believable length: what gives them away is standing between two that did not.
 */
describe("what stands between two of them", () => {
  const filler = (n: number) => at(n, `Paragraph number ${n} speaks of another matter.`, `Il paragrafo ${n} parla di tutt'altro.`);

  it("is doubted with them", () => {
    expect(found([
      filler(1), at(2, LONG, "Sistemi."), filler(3), filler(4), at(5, LONG, "Sistemi."), filler(6),
    ])).toEqual({ 2: "length", 3: "between", 4: "between", 5: "length" });
  });

  it("is not, when they are far apart or in different documents", () => {
    const far = Array.from({ length: 12 }, (_, n) => filler(n + 2));
    expect(found([at(1, LONG, "Sistemi."), ...far, at(20, LONG, "Sistemi.")])).toEqual({ 1: "length", 20: "length" });
    expect(Object.keys(Object.fromEntries(misplaced([
      at(1, LONG, "Sistemi."), filler(2), at(1, LONG, "Sistemi.", "c2.xhtml"),
    ], "en", "it")))).toEqual(["c1.xhtml#1", "c2.xhtml#1"]);
  });
});
