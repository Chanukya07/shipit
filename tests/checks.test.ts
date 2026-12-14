import { describe, expect, it } from "vitest";
import { checkJsSyntax, jsIdLookups, runStaticChecks } from "@/lib/checks";
import type { Plan } from "@/lib/schemas";

const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width">
<link rel="stylesheet" href="style.css"><script src="app.js" defer></script></head>
<body><input id="task-input"><button id="add-button">Add</button><ul id="task-list"></ul></body></html>`;
const css = "body { font-family: sans-serif; margin: 0; padding: 2rem; } button { padding: .5rem 1rem; border-radius: 6px; }";
const js = `const input = document.getElementById("task-input");
document.getElementById("add-button").addEventListener("click", () => {
  const li = document.createElement("li"); li.textContent = input.value;
  document.querySelector("#task-list").appendChild(li);
});`;

const plan = {
  uiElements: [
    { id: "task-input", element: "input", purpose: "" },
    { id: "add-button", element: "button", purpose: "" },
    { id: "task-list", element: "ul", purpose: "" },
  ],
} as Plan;

const byName = (files: Record<string, string>, p?: Plan) =>
  Object.fromEntries(runStaticChecks(files, p).map((r) => [r.name, r]));

describe("static checks", () => {
  it("passes a correct app", () => {
    const results = runStaticChecks({ "index.html": html, "style.css": css, "app.js": js }, plan);
    expect(results.filter((r) => !r.passed)).toEqual([]);
  });

  it("flags a JS syntax error", () => {
    const r = byName({ "index.html": html, "style.css": css, "app.js": "function (" });
    expect(r["js-syntax"].passed).toBe(false);
  });

  it("flags a dangling getElementById", () => {
    const r = byName({ "index.html": html, "style.css": css, "app.js": js.replace('"add-button"', '"add-btn"') }, plan);
    expect(r["dom-references"].passed).toBe(false);
    expect(r["dom-references"].details).toContain("add-btn");
  });

  it("allows ids that JS creates itself", () => {
    const created = `const d = document.createElement("div"); d.id = "toast"; document.body.append(d); document.getElementById("toast").textContent = "hi";`;
    expect(byName({ "index.html": html, "style.css": css, "app.js": created })["dom-references"].passed).toBe(true);
  });

  it("flags a missing planned id", () => {
    const r = byName({ "index.html": html.replace('id="task-list"', ""), "style.css": css, "app.js": "" }, plan);
    expect(r["planned-ids-present"].passed).toBe(false);
  });

  it("flags a planned id that only app.js sets", () => {
    const rowJs = `${js}\nconst row = document.createElement("li"); row.id = "task-row";`;
    const withRow = { ...plan, uiElements: [...plan.uiElements, { id: "task-row", element: "li", purpose: "" }] } as Plan;
    const r = byName({ "index.html": html, "style.css": css, "app.js": rowJs }, withRow);
    expect(r["planned-ids-present"].passed).toBe(false);
    expect(r["planned-ids-present"].details).toContain("task-row");
  });

  it("flags unlinked assets and external scripts", () => {
    const bad = html.replace('<link rel="stylesheet" href="style.css">', '<script src="https://cdn.example.com/x.js"></script>');
    const r = byName({ "index.html": bad, "style.css": css, "app.js": js });
    expect(r["html-links-assets"].passed).toBe(false);
    expect(r["no-external-scripts"].passed).toBe(false);
  });

  it("parses modules and finds lookups", () => {
    expect(checkJsSyntax("import x from './y.js'; export const a = 1;").ok).toBe(true);
    expect([...jsIdLookups("document.querySelector('#a'); document.getElementById(`b`)")]).toEqual(["b", "a"]);
  });
});
