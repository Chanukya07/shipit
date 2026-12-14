import type { Message } from "../llm";
import {
  CodeSchema,
  EditsJsonSchema,
  EditsSchema,
  type CodeOutput,
  type EditsOutput,
  type GeneratedFile,
  type Issue,
  type Plan,
} from "../schemas";
import { callModel, generateObject, type AgentContext } from "./base";

const RULES = `Hard rules:
- Use the exact element ids from the spec's uiElements, and write every one of them in index.html.
- Never give an id to an element app.js creates more than once (rows, cards, cells): use a class.
- Feature-detect browser APIs that may be missing (navigator.clipboard, URL.createObjectURL) and
  show a message instead of throwing.
- Every id app.js looks up must exist in index.html (or be created by app.js before use).
- No placeholders, TODOs or "rest of code" comments. Ship the whole thing.
- Guard against empty input and keep the app from throwing at runtime.`;

const SYSTEM = `You are the Coder in ShipIt, a team of AI agents that builds small web apps.
Write a complete, working single-page app from the spec as exactly three files:
- index.html: valid HTML5 with <meta name="viewport">, linking style.css with
  <link rel="stylesheet" href="style.css"> and app.js with <script src="app.js" defer></script>.
- style.css: polished, modern, responsive styling. Good spacing, readable type, clear focus states.
- app.js: vanilla JavaScript. No frameworks, no imports, no external URLs, no fetch calls.
Keep it compact: clear code, no long comments, CSS under about 150 lines.

${RULES}`;

const FIX_SYSTEM = `You are the Coder in ShipIt, fixing a small web app (index.html, style.css, app.js;
vanilla JavaScript, no external URLs) that you wrote earlier.
Return search/replace edits, not whole files. Each "find" must be copied exactly from the current
file, a few whole lines long and unique in that file. Change only what the problems need.

${RULES}`;

const specBlock = (plan: Plan) => `SPEC\n${JSON.stringify(plan)}`;

const FORMAT = `Output format (plain text, not JSON, no markdown fences):
=== index.html ===
...full file...
=== style.css ===
...full file...
=== app.js ===
...full file...
=== notes ===
One sentence on how it works.`;

/** Parses the "=== path ===" blocks the coder writes. Plain text avoids JSON escaping failures and tokens. */
export function parseFileBlocks(text: string): CodeOutput | string {
  const parts = text.split(/^===\s*([\w.]+)\s*===\s*$/m);
  const blocks = new Map<string, string>();
  for (let i = 1; i < parts.length; i += 2) {
    blocks.set(parts[i].trim(), parts[i + 1].replace(/^\n+/, "").replace(/^```\w*\n|\n```\s*$/g, "").trimEnd() + "\n");
  }
  const candidate = {
    files: (["index.html", "style.css", "app.js"] as const).map((path) => ({ path, content: blocks.get(path) ?? "" })),
    notes: (blocks.get("notes") ?? "").trim(),
  };
  const missing = candidate.files.filter((f) => !f.content.trim()).map((f) => f.path);
  if (missing.length) return `missing or empty: ${missing.join(", ")} (the answer may have been cut off)`;
  const result = CodeSchema.safeParse(candidate);
  return result.success ? result.data : result.error.issues.map((i) => i.message).join("; ");
}

export async function runCoder(ctx: AgentContext, plan: Plan): Promise<CodeOutput> {
  const messages: Message[] = [
    { role: "system", content: `${SYSTEM}\n\n${FORMAT}` },
    { role: "user", content: `${specBlock(plan)}\n\nWrite the three files now.` },
  ];
  let problem = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await callModel(ctx, "coder", { messages, temperature: 0.2, maxTokens: 7_000 });
    const parsed = parseFileBlocks(res.content ?? "");
    if (typeof parsed !== "string") return parsed;
    problem = parsed;
    if (attempt === 1) {
      ctx.emit({ type: "retry", agent: "coder", reason: `Output incomplete (${problem.slice(0, 120)}). Asking for a more compact version.` });
      messages.splice(2);
      messages.push({ role: "user", content: `Your previous answer was unusable: ${problem}. Write all three files again, more compactly, in the exact format.` });
    }
  }
  throw new Error(`coder produced unusable output after 2 tries: ${problem}`);
}

export interface EditResult {
  files: GeneratedFile[];
  applied: number;
  failed: { path: string; find: string }[];
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Applies search/replace edits. Falls back to a whitespace-insensitive match when the exact text isn't found. */
export function applyEdits(files: GeneratedFile[], edits: EditsOutput["edits"]): EditResult {
  const out = files.map((f) => ({ ...f }));
  let applied = 0;
  const failed: EditResult["failed"] = [];
  for (const edit of edits) {
    const file = out.find((f) => f.path === edit.path);
    if (!file) {
      failed.push({ path: edit.path, find: edit.find });
      continue;
    }
    if (edit.find === "") {
      file.content = `${file.content.trimEnd()}\n${edit.replace}\n`;
      applied++;
      continue;
    }
    if (file.content.includes(edit.find)) {
      file.content = file.content.replace(edit.find, () => edit.replace);
      applied++;
      continue;
    }
    const loose = new RegExp(edit.find.trim().split(/\s+/).map(escapeRe).join("\\s+"));
    if (edit.find.trim() && loose.test(file.content)) {
      file.content = file.content.replace(loose, () => edit.replace);
      applied++;
      continue;
    }
    failed.push({ path: edit.path, find: edit.find });
  }
  return { files: out, applied, failed };
}

/**
 * Self-correction pass: targeted edits for the concrete issues found by checks and review.
 * Edits keep the request inside Groq's free-tier tokens per minute; whole files would not fit.
 */
export async function runCoderFix(
  ctx: AgentContext,
  plan: Plan,
  files: GeneratedFile[],
  issues: Issue[],
): Promise<CodeOutput> {
  const problems = issues.map((i, n) => `${n + 1}. [${i.severity}] ${i.file}: ${i.description}`).join("\n");
  // style.css is only sent when a problem is about styling.
  const needsCss = /style\.css|\bcss\b|styl/i.test(problems);
  let current = files;
  let note = "";

  for (let round = 1; round <= 2; round++) {
    const shown = current
      .filter((f) => f.path !== "style.css" || needsCss)
      .map((f) => `--- ${f.path} ---\n${f.content}`)
      .join("\n\n");
    const out = await generateObject(ctx, "coder", {
      system: FIX_SYSTEM,
      user: `${specBlock(plan)}

CURRENT FILES
${shown}

PROBLEMS TO FIX
${problems}
${note}
Return the edits that fix every problem above without breaking anything else.`,
      schemaName: "edits",
      jsonSchema: EditsJsonSchema as unknown as Record<string, unknown>,
      zod: EditsSchema,
      temperature: 0.1,
      maxTokens: 3_000,
    });
    const result = applyEdits(current, out.edits);
    current = result.files;
    if (!result.failed.length) return { files: current, notes: out.notes };
    ctx.emit({
      type: "retry",
      agent: "coder",
      reason: `${result.failed.length} of ${out.edits.length} edit(s) didn't match the current code${round === 1 ? "; asking for exact text" : ""}.`,
    });
    if (round === 1) {
      note = `\nYour previous edits for these did not match any text (copy "find" exactly from CURRENT FILES):\n${result.failed
        .map((f) => `- ${f.path}: ${JSON.stringify(f.find.slice(0, 200))}`)
        .join("\n")}\n`;
    } else {
      return { files: current, notes: out.notes };
    }
  }
  return { files: current, notes: "" };
}
