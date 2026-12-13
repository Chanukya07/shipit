import { runStaticChecks, type FileMap } from "../checks";
import type { Message, ToolDefinition } from "../llm";
import { ReviewJsonSchema, ReviewSchema, type CheckResult, type Plan, type Review } from "../schemas";
import { callModel, type AgentContext } from "./base";

/**
 * The Reviewer is a tool-using agent. It inspects the generated code through
 * tools (read files, search, run static checks) and must finish by calling
 * submit_review with a structured verdict.
 */

const SYSTEM = `You are the Reviewer in ShipIt, a team of AI agents that builds small web apps.
Decide whether the generated app meets the spec. Base every verdict on the code, not on guesses.

You already have the static check results, index.html and app.js below. Usually that is enough:
judge each acceptance criterion and call submit_review right away. Use read_file or search_code
only for something you cannot see (style.css, or a part marked as cut). Tokens are scarce.

For each acceptance criterion, decide met/not met and cite evidence from the code.
Severity: "blocker" = the app breaks, a criterion is unmet, or a static check failed.
"minor" = polish. Set passed=true only when every criterion is met and there are no blockers.
Be strict but fair; don't invent problems. Call submit_review exactly once.`;

const MAX_STEPS = 4;
/** About 3,500 tokens of code in the first message keeps a review inside Groq's 8K tokens/minute. */
const INLINE_CODE_CHARS = 12_000;

export const reviewerTools: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "run_static_checks",
      description: "Run deterministic checks: files present, assets linked, JS syntax, planned ids, dangling DOM lookups.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List generated files with their sizes.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a generated file with line numbers.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", enum: ["index.html", "style.css", "app.js"] } },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_code",
      description: "Case-insensitive text search across all files. Returns matching lines.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "submit_review",
      description: "Submit the final verdict. Call exactly once, at the end.",
      parameters: ReviewJsonSchema as unknown as Record<string, unknown>,
    },
  },
];

export function executeReviewerTool(name: string, args: Record<string, unknown>, files: FileMap, plan: Plan): string {
  switch (name) {
    case "run_static_checks":
      return runStaticChecks(files, plan)
        .map((r) => `${r.passed ? "PASS" : "FAIL"} [${r.severity}] ${r.name}: ${r.details}`)
        .join("\n");
    case "list_files":
      return Object.entries(files)
        .map(([p, c]) => `${p} (${c.length} bytes, ${c.split("\n").length} lines)`)
        .join("\n");
    case "read_file": {
      const path = String(args.path ?? "");
      const content = files[path];
      if (content === undefined) return `No such file: ${path}`;
      return content
        .split("\n")
        .map((line, i) => `${String(i + 1).padStart(4)}  ${line}`)
        .join("\n")
        .slice(0, INLINE_CODE_CHARS);
    }
    case "search_code": {
      const query = String(args.query ?? "").toLowerCase();
      if (!query) return "Empty query";
      const hits: string[] = [];
      for (const [path, content] of Object.entries(files)) {
        content.split("\n").forEach((line, i) => {
          if (line.toLowerCase().includes(query)) hits.push(`${path}:${i + 1}: ${line.trim().slice(0, 200)}`);
        });
      }
      return hits.length ? hits.slice(0, 40).join("\n") : "No matches";
    }
    default:
      return `Unknown tool: ${name}`;
  }
}

function summarizeChecks(text: string): string {
  const lines = text.split("\n");
  const failed = lines.filter((l) => l.startsWith("FAIL")).map((l) => l.split(" ")[2]?.replace(":", ""));
  return failed.length ? `${lines.length - failed.length}/${lines.length} passed; failed: ${failed.join(", ")}` : `${lines.length}/${lines.length} passed`;
}

function summarize(text: string): string {
  const firstLine = text.split("\n")[0];
  const lines = text.split("\n").length;
  return lines > 1 ? `${firstLine.slice(0, 120)} … (${lines} lines)` : firstLine.slice(0, 160);
}

export async function runReviewer(
  ctx: AgentContext,
  plan: Plan,
  files: FileMap,
  checks: CheckResult[],
): Promise<Review> {
  const checkText = checks.map((r) => `${r.passed ? "PASS" : "FAIL"} [${r.severity}] ${r.name}: ${r.details}`).join("\n");
  const messages: Message[] = [
    { role: "system", content: SYSTEM },
    { role: "user", content: `SPEC\n${JSON.stringify(plan)}\n\nSTATIC CHECKS\n${checkText}\n\n${inlineCode(files)}` },
  ];

  for (let step = 1; step <= MAX_STEPS; step++) {
    const res = await callModel(ctx, "reviewer", { messages, tools: reviewerTools, temperature: 0, maxTokens: 2000 });
    messages.push({ role: "assistant", content: res.content, tool_calls: res.toolCalls.length ? res.toolCalls : undefined });

    if (!res.toolCalls.length) {
      messages.push({ role: "user", content: "Finish now by calling submit_review." });
      continue;
    }

    for (const call of res.toolCalls) {
      let args: Record<string, unknown> = {};
      try {
        args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
      } catch {
        messages.push({ role: "tool", tool_call_id: call.id, content: "Arguments were not valid JSON. Try again." });
        continue;
      }

      if (call.function.name === "submit_review") {
        const parsed = ReviewSchema.safeParse(args);
        if (parsed.success) {
          ctx.emit({ type: "tool_call", agent: "reviewer", name: "submit_review", args: "", result: parsed.data.passed ? "passed" : "changes requested" });
          return reconcile(parsed.data, checks);
        }
        const why = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
        ctx.emit({ type: "retry", agent: "reviewer", reason: `submit_review arguments invalid (${why.slice(0, 140)})` });
        messages.push({ role: "tool", tool_call_id: call.id, content: `Invalid review: ${why}. Call submit_review again.` });
        continue;
      }

      const result = executeReviewerTool(call.function.name, args, files, plan);
      ctx.emit({
        type: "tool_call",
        agent: "reviewer",
        name: call.function.name,
        args: Object.keys(args).length ? JSON.stringify(args) : "",
        result:
          call.function.name === "run_static_checks"
            ? summarizeChecks(result)
            : summarize(result),
      });
      messages.push({ role: "tool", tool_call_id: call.id, content: result });
    }
  }

  // The agent ran out of steps: fall back to a verdict from the deterministic checks only.
  ctx.emit({ type: "log", agent: "reviewer", message: "Reviewer hit its step limit; using static checks as the verdict." });
  return reconcile({ passed: true, criteria: [], issues: [] }, checks);
}

/** index.html and app.js, cut to fit the token budget (app.js gets most of it). */
function inlineCode(files: FileMap): string {
  const html = files["index.html"] ?? "";
  const htmlPart = html.slice(0, Math.min(html.length, 4_000));
  const js = (files["app.js"] ?? "").slice(0, INLINE_CODE_CHARS - htmlPart.length);
  const cut = (full: string, part: string, path: string) =>
    part.length < full.length ? `\n[cut at ${part.length} of ${full.length} chars; use read_file("${path}") or search_code for the rest]` : "";
  return `--- index.html ---\n${htmlPart}${cut(html, htmlPart, "index.html")}\n\n--- app.js ---\n${js}${cut(files["app.js"] ?? "", js, "app.js")}`;
}

/** A failing blocker check always overrides an optimistic LLM verdict. */
export function reconcile(review: Review, checks: CheckResult[]): Review {
  const failed = checks.filter((c) => !c.passed && c.severity === "blocker");
  const issues = [...review.issues];
  for (const c of failed) {
    if (!issues.some((i) => i.description.includes(c.details))) {
      issues.push({ severity: "blocker", file: "static-check", description: `${c.name}: ${c.details}` });
    }
  }
  const unmet = review.criteria.some((c) => !c.met);
  const blockers = issues.some((i) => i.severity === "blocker");
  return { ...review, issues, passed: review.passed && !blockers && !unmet };
}
