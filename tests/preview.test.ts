import { describe, expect, it } from "vitest";
import { buildPreviewHtml } from "@/lib/preview";

describe("buildPreviewHtml", () => {
  const files = {
    "index.html": '<html><head><link rel="stylesheet" href="style.css"><script src="app.js" defer></script></head><body><p id="x"></p></body></html>',
    "style.css": "p { color: red; }",
    "app.js": 'document.getElementById("x").textContent = "</script>";',
  };

  it("inlines css and moves js to the end of body", () => {
    const out = buildPreviewHtml(files, { reporter: false });
    expect(out).toContain("<style>\np { color: red; }");
    expect(out).not.toContain('src="app.js"');
    expect(out.indexOf("getElementById")).toBeGreaterThan(out.indexOf('<p id="x">'));
  });

  it("escapes closing script tags inside JS", () => {
    expect(buildPreviewHtml(files)).toContain("<\\/script>");
  });

  it("injects the error reporter into head", () => {
    expect(buildPreviewHtml(files)).toContain("shipit-preview");
  });
});
