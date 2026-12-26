import { describe, expect, it } from "vitest";
import { looksLikeCode } from "../analyze/code-line.ts";

/**
 * Every example is a paragraph of a real book: a listing set in `<p>`, one
 * line each, where no element and no stylesheet says it is code.
 */
describe("a paragraph that is a line of code", () => {
  it.each([
    "const { app, BrowserWindow } = require('electron')",
    "<0>1. import</0><1> </1><2>{ Injectable</2><3> } </3><4>from</4><5> </5><6>'@angular/core'</6><7>;</7>",
    "<0> }</0>",
    "});",
    "<0> win.loadFile(\"index.html\")</0>",
    "app.whenReady().then(createWindow)",
    "<0>20. </0><1>this</1><2>.appInsights.trackPageView({ name, uri});</2>",
    "<0> \"dev:macos\": \"electron-builder --macos --dir\",</0>",
    "<0> label: \"About the app\",</0>",
    "<0> description: \"Everything there is to know about the app\",</0>",
    "process.env.USER_ID",
    "<0>$ npm install -g @vue/cli</0>",
    "npm install electron --save-dev",
    "<0>def</0><1> </1><2>agent_node</2><3>(</3><4>state</4><5>):</5>",
    "<0>return</0><1> </1><2>\"live_weather_node\"</2>",
    "<0> <p class=\"small text-muted\">5 min ago</p></0>",
    "SELECT * from tasks",
    "<0> throw err</0>",
    "let total = 0",
    "{{$node[\"PDF Parser\"].json[\"text\"]}}",
  ])("is known by its shape: %s", (source) => {
    expect(looksLikeCode(source)).toBe(true);
  });

  /** Calling one of these code leaves a paragraph of the book untranslated. */
  it.each([
    "In the previous snippet, AuthModule imports UsersModule.",
    "The <0>src/</0> directory",
    "Set the <0>Email Body</0> to <1>{{$node[\"OpenAI\"].json[\"response\"]}}</1>",
    "New Signup: {{$node[\"Google Sheets\"].json[\"Name\"]}}",
    "A telephone line goes cold;",
    "<base href> and routerLink",
    "English: 'Thank you.'",
    "Research: \"find papers,\" \"analyze data,\" \"draft\"",
    "Agent = LLM + Memory + Planning + Tool Use",
    "if you want to know more (and you should), read the next chapter:",
    "return to the main page (the one you opened first) and press Save;",
    "Node is a runtime.",
    "https://docs.n8n.io/courses/",
    "12",
    "",
    "// This function capitalizes the first letter",
    "Grand Junction",
  ])("is not mistaken for one: %s", (source) => {
    expect(looksLikeCode(source)).toBe(false);
  });
});
