import { parse } from "acorn";
import { FILE_PATHS, MAX_FILE_BYTES, type CheckResult, type GeneratedFile, type Plan } from "./schemas";

/**
 * Deterministic static checks. They never execute generated code, so they are
 * safe to run on the public server. They give the reviewer agent hard facts
 * and catch the most common LLM mistakes (missing ids, broken syntax, files
 * that are never linked).
 */

export type FileMap = Record<string, string>;

export const toFileMap = (files: GeneratedFile[]): FileMap =>
  Object.fromEntries(files.map((f) => [f.path, f.content]));

export function htmlIds(html: string): Set<string> {
  const ids = new Set<string>();
  for (const m of html.matchAll(/\bid\s*=\s*["']([^"']+)["']/gi)) ids.add(m[1]);
  return ids;
}

/** ids the JS looks up with getElementById('x') or querySelector('#x'). */
export function jsIdLookups(js: string): Set<string> {
  const ids = new Set<string>();
  for (const m of js.matchAll(/getElementById\(\s*["'`]([^"'`$]+)["'`]\s*\)/g)) ids.add(m[1]);
  for (const m of js.matchAll(/querySelector(?:All)?\(\s*["'`]#([a-zA-Z][\w-]*)["'`]\s*\)/g)) ids.add(m[1]);
  return ids;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    count++;
    i = haystack.indexOf(needle, i + needle.length);
  }
  return count;
}

export function checkJsSyntax(js: string): { ok: boolean; error?: string } {
  for (const sourceType of ["script", "module"] as const) {
    try {
      parse(js, { ecmaVersion: "latest", sourceType });
      return { ok: true };
    } catch (err) {
      if (sourceType === "module") return { ok: false, error: (err as Error).message };
    }
  }
  return { ok: false, error: "unparseable" };
}

export function runStaticChecks(files: FileMap, plan?: Plan): CheckResult[] {
  const results: CheckResult[] = [];
  const html = files["index.html"] ?? "";
  const css = files["style.css"] ?? "";
  const js = files["app.js"] ?? "";

  const missing = FILE_PATHS.filter((p) => !files[p]?.trim());
  results.push({
    name: "all-files-present",
    passed: missing.length === 0,
    severity: "blocker",
    details: missing.length ? `Missing or empty: ${missing.join(", ")}` : "index.html, style.css and app.js present",
  });

  const tooBig = FILE_PATHS.filter((p) => (files[p]?.length ?? 0) > MAX_FILE_BYTES);
  results.push({
    name: "file-size",
    passed: tooBig.length === 0,
    severity: "blocker",
    details: tooBig.length ? `Over ${MAX_FILE_BYTES} bytes: ${tooBig.join(", ")}` : "All files within size limit",
  });

  const linksCss = /<link[^>]+href\s*=\s*["']\.?\/?style\.css["']/i.test(html);
  const linksJs = /<script[^>]+src\s*=\s*["']\.?\/?app\.js["']/i.test(html);
  results.push({
    name: "html-links-assets",
    passed: linksCss && linksJs,
    severity: "blocker",
    details:
      linksCss && linksJs
        ? "index.html links style.css and app.js"
        : `index.html does not link ${[!linksCss && "style.css", !linksJs && "app.js"].filter(Boolean).join(" or ")}`,
  });

  const externalScripts = [...html.matchAll(/<script[^>]+src\s*=\s*["'](https?:)?\/\/[^"']+["']/gi)].map((m) => m[0]);
  results.push({
    name: "no-external-scripts",
    passed: externalScripts.length === 0,
    severity: "blocker",
    details: externalScripts.length
      ? `Loads external scripts (apps must be self-contained): ${externalScripts.length}`
      : "No external scripts",
  });

  const syntax = checkJsSyntax(js);
  results.push({
    name: "js-syntax",
    passed: syntax.ok,
    severity: "blocker",
    details: syntax.ok ? "app.js parses" : `app.js syntax error: ${syntax.error}`,
  });

  const ids = htmlIds(html);
  if (plan) {
    // Planned ids are the page's fixed UI, so they must be in the HTML at load. An id only set in JS
    // (often on repeated rows) doesn't exist until something runs, and repeats if it does.
    const missingPlanned = plan.uiElements.map((e) => e.id).filter((id) => !ids.has(id));
    results.push({
      name: "planned-ids-present",
      passed: missingPlanned.length === 0,
      severity: "blocker",
      details: missingPlanned.length
        ? `Planned element ids missing from index.html (put them in the markup; use classes for repeated rows): ${missingPlanned.join(", ")}`
        : `All ${plan.uiElements.length} planned ids present`,
    });
  }

  // An id that JS looks up but never exists in HTML and is never created in JS -> null reference at runtime.
  const dangling = [...jsIdLookups(js)].filter((id) => {
    if (ids.has(id)) return false;
    const lookups =
      countOccurrences(js, `getElementById('${id}')`) +
      countOccurrences(js, `getElementById("${id}")`) +
      countOccurrences(js, `#${id}`);
    return countOccurrences(js, id) <= lookups; // the id only appears inside lookups
  });
  results.push({
    name: "dom-references",
    passed: dangling.length === 0,
    severity: "blocker",
    details: dangling.length
      ? `app.js looks up ids that don't exist: ${dangling.join(", ")}`
      : "Every id app.js looks up exists",
  });

  const hasViewport = /<meta[^>]+name\s*=\s*["']viewport["']/i.test(html);
  results.push({
    name: "responsive-meta",
    passed: hasViewport,
    severity: "minor",
    details: hasViewport ? "Has a viewport meta tag" : "No viewport meta tag; the app may look wrong on phones",
  });

  results.push({
    name: "css-not-trivial",
    passed: css.trim().length > 80,
    severity: "minor",
    details: css.trim().length > 80 ? "style.css has real styling" : "style.css is nearly empty",
  });

  return results;
}

export const blockingFailures = (results: CheckResult[]) =>
  results.filter((r) => !r.passed && r.severity === "blocker");
