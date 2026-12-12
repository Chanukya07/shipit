import { CodeJsonSchema, CodeSchema, type CodeOutput, type GeneratedFile, type Issue, type Plan } from "../schemas";
import { generateObject, type AgentContext } from "./base";

const SYSTEM = `You are the Coder in ShipIt, a team of AI agents that builds small web apps.
Write a complete, working single-page app from the spec as exactly three files:
- index.html: valid HTML5 with <meta name="viewport">, linking style.css with
  <link rel="stylesheet" href="style.css"> and app.js with <script src="app.js" defer></script>.
- style.css: polished, modern, responsive styling. Good spacing, readable type, clear focus states.
- app.js: vanilla JavaScript. No frameworks, no imports, no external URLs, no fetch calls.

Hard rules:
- Use the exact element ids from the spec's uiElements.
- Every id app.js looks up must exist in index.html (or be created by app.js before use).
- No placeholders, TODOs or "rest of code" comments. Ship the whole thing.
- Guard against empty input and keep the app from throwing at runtime.`;

const specBlock = (plan: Plan) => `SPEC
${JSON.stringify(plan, null, 2)}`;

export async function runCoder(ctx: AgentContext, plan: Plan): Promise<CodeOutput> {
  return generateObject(ctx, "coder", {
    system: SYSTEM,
    user: `${specBlock(plan)}\n\nWrite the three files now.`,
    schemaName: "code",
    jsonSchema: CodeJsonSchema as unknown as Record<string, unknown>,
    zod: CodeSchema,
    temperature: 0.2,
    maxTokens: 16_000,
  });
}

/** Self-correction pass: rewrite the files to fix concrete issues found by checks and review. */
export async function runCoderFix(
  ctx: AgentContext,
  plan: Plan,
  files: GeneratedFile[],
  issues: Issue[],
): Promise<CodeOutput> {
  const current = files.map((f) => `--- ${f.path} ---\n${f.content}`).join("\n\n");
  const problems = issues.map((i, n) => `${n + 1}. [${i.severity}] ${i.file}: ${i.description}`).join("\n");
  return generateObject(ctx, "coder", {
    system: SYSTEM,
    user: `${specBlock(plan)}

CURRENT FILES
${current}

PROBLEMS TO FIX
${problems}

Fix every problem above without breaking anything else. Return all three complete files.`,
    schemaName: "code",
    jsonSchema: CodeJsonSchema as unknown as Record<string, unknown>,
    zod: CodeSchema,
    temperature: 0.1,
    maxTokens: 16_000,
  });
}
