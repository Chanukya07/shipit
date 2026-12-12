/**
 * Turns the three generated files into one self-contained HTML document for a
 * sandboxed iframe (srcdoc). Runs in the browser and in Node (evals).
 */

export const PREVIEW_MESSAGE_SOURCE = "shipit-preview";

const ERROR_REPORTER = `<script>
(function(){
  function send(kind, message){
    try { parent.postMessage({ source: "${PREVIEW_MESSAGE_SOURCE}", kind: kind, message: String(message).slice(0, 500) }, "*"); } catch (e) {}
  }
  window.addEventListener("error", function(e){ send("error", e.message || "Script error"); });
  window.addEventListener("unhandledrejection", function(e){ send("error", "Unhandled promise rejection: " + (e.reason && e.reason.message || e.reason)); });
  var origError = console.error;
  console.error = function(){ send("console", Array.prototype.join.call(arguments, " ")); return origError.apply(console, arguments); };
  window.addEventListener("load", function(){ send("loaded", "ok"); });
})();
</script>`;

const escapeScript = (js: string) => js.replace(/<\/script/gi, "<\\/script");
const escapeStyle = (css: string) => css.replace(/<\/style/gi, "<\\/style");

export function buildPreviewHtml(files: Record<string, string>, opts: { reporter?: boolean } = {}): string {
  let html = files["index.html"] ?? "<!doctype html><html><head></head><body></body></html>";
  const css = files["style.css"] ?? "";
  const js = files["app.js"] ?? "";
  const reporter = opts.reporter ?? true;

  let cssInlined = false;
  html = html.replace(/<link[^>]+href\s*=\s*["']\.?\/?style\.css["'][^>]*>/gi, () => {
    cssInlined = true;
    return `<style>\n${escapeStyle(css)}\n</style>`;
  });
  if (!cssInlined && css) html = insertBefore(html, /<\/head>/i, `<style>\n${escapeStyle(css)}\n</style>`);

  // Move app.js to the end of <body>: same effect as `defer`, and top-level
  // functions stay global so inline onclick="..." handlers keep working.
  let isModule = false;
  html = html.replace(/<script([^>]*?)\s+src\s*=\s*["']\.?\/?app\.js["']([^>]*)>\s*<\/script>/gi, (_m, pre: string, post: string) => {
    if (/type\s*=\s*["']module["']/i.test(`${pre} ${post}`)) isModule = true;
    return "";
  });
  if (js) {
    html = insertBefore(html, /<\/body>/i, `<script${isModule ? ' type="module"' : ""}>\n${escapeScript(js)}\n</script>`);
  }

  if (reporter) {
    html = /<head[^>]*>/i.test(html)
      ? html.replace(/<head[^>]*>/i, (m) => `${m}\n${ERROR_REPORTER}`)
      : `${ERROR_REPORTER}\n${html}`;
  }
  return html;
}

function insertBefore(html: string, pattern: RegExp, snippet: string): string {
  return pattern.test(html) ? html.replace(pattern, (m) => `${snippet}\n${m}`) : `${html}\n${snippet}`;
}
