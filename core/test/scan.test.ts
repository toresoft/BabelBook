import { describe, expect, it } from "vitest";
import { decodeEntities, escapeAttr, escapeText, scan } from "../epub/scan.ts";

const doc = (body: string) =>
  `<?xml version="1.0" encoding="utf-8"?>`
  + `<html xmlns="http://www.w3.org/1999/xhtml"><body>${body}</body></html>`;

describe("scan", () => {
  it("reports a text range that slices back to the same bytes", () => {
    const source = doc("<p>Hello</p>");
    const text = scan(source, "c1.xhtml").find((e) => e.kind === "text" && e.text === "Hello");
    expect(text).toBeDefined();
    expect(source.slice(text!.rawStart, text!.rawEnd)).toBe("Hello");
  });

  it("keeps an entity inside a single text event and decodes it", () => {
    const source = doc("<p>a &amp; b</p>");
    const text = scan(source, "c1.xhtml").find((e) => e.kind === "text" && e.text?.includes("&"));
    expect(text!.text).toBe("a & b");
    expect(source.slice(text!.rawStart, text!.rawEnd)).toBe("a &amp; b");
  });

  it("parses an XHTML 1.0 named entity that plain XML does not know", () => {
    const source = doc("<p>&copy; 2026 &hellip;</p>");
    const events = scan(source, "c1.xhtml");
    const text = events.find((e) => e.kind === "text");
    expect(text!.text).toBe("© 2026 …");
    expect(text!.reliable).toBe(true);
  });

  it("reports attribute value offsets relative to the opening tag", () => {
    const source = doc(`<img src="x.png" alt="A cat"/>`);
    const open = scan(source, "c1.xhtml").find((e) => e.kind === "opentag" && e.name === "img");
    const alt = open!.attrs!.find((a) => a.name === "alt")!;
    const tag = source.slice(open!.rawStart, open!.rawEnd);
    expect(tag.slice(alt.start, alt.end)).toBe("A cat");
  });

  /**
   * Production break: documentation turned into an EPUB is full of HTML's
   * short form, `<a href="sdk.js" download>`. It is not XML, but nothing about
   * it is in doubt: the tag ends where it ends, and there is no value to
   * locate. Called unreliable, it made its paragraph untouchable.
   */
  it.each([
    [`<a href="x.js" download>file</a>`, ["href"]],
    [`<a download href="x.js">file</a>`, ["href"]],
    [`<Banner title="Trouble?" question></Banner>`, ["title"]],
  ])("trusts a tag whose attribute has no value: %s", (markup, located) => {
    const source = doc(`<p>${markup}</p>`);
    const open = scan(source, "c1.xhtml").filter((e) => e.kind === "opentag").at(-1)!;

    expect(open.reliable).toBe(true);
    expect(open.attrs!.map((a) => a.name)).toEqual(located);
    expect(source.slice(open.rawStart, open.rawEnd)).toBe(markup.slice(0, markup.indexOf(">") + 1));
  });

  // The parser reads these three wrong, not merely short: a value nobody
  // quoted, two attributes run together, a self-closing tag it leaves open.
  it.each([
    `<a download=download>file</a>`,
    `<a href="x.js"download>file</a>`,
    `<img src="a.png" alt/>`,
  ])("still distrusts %s", (markup) => {
    const open = scan(doc(`<p>${markup}</p>`), "c1.xhtml").filter((e) => e.kind === "opentag").at(-1)!;

    expect(open.reliable).toBe(false);
  });
});

describe("escaping", () => {
  it("round-trips through decode after escape", () => {
    expect(decodeEntities(escapeText("a & b < c"))).toBe("a & b < c");
    expect(escapeAttr('say "hi"')).toContain("&quot;");
  });
});
