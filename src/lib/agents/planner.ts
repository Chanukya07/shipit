import { PlanJsonSchema, PlanSchema, type Plan } from "../schemas";
import { generateObject, type AgentContext } from "./base";

const SYSTEM = `You are the Planner in ShipIt, a team of AI agents that builds small web apps.
Turn the user's one-line idea into a precise, buildable spec for a single-page app made of exactly
three files: index.html, style.css and app.js (vanilla JavaScript, no frameworks, no external
libraries, no network calls, no build step). Persist data with localStorage when it helps.

Rules:
- Keep scope small enough to build well in one pass: 3-6 features.
- List EVERY interactive or dynamic element in uiElements with a kebab-case id. The coder must use
  exactly these ids, and automated checks will verify them.
- Acceptance criteria must be concrete and checkable by reading the code
  (e.g. "Clicking #add-button with text in #task-input appends an <li> to #task-list").
- If the idea is unsafe, deceptive (phishing, fake login pages) or not a web app, plan a harmless
  app that best matches the safe part of the request and say so in the summary.`;

export async function runPlanner(ctx: AgentContext, idea: string): Promise<Plan> {
  return generateObject(ctx, "planner", {
    system: SYSTEM,
    user: `App idea: ${idea}`,
    schemaName: "plan",
    jsonSchema: PlanJsonSchema as unknown as Record<string, unknown>,
    zod: PlanSchema,
    temperature: 0.3,
    maxTokens: 4096,
  });
}
