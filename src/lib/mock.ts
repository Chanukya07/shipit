import type { ChatRequest, ChatResponse, LLMProvider } from "./llm";
import type { CodeOutput, Plan, Review } from "./schemas";

/**
 * A scripted provider for tests and offline demos (SHIPIT_MOCK=1).
 * The first coder attempt contains a deliberate bug (a dangling DOM id) so the
 * self-correction loop is exercised end to end without an API key.
 */

const plan: Plan = {
  appName: "Click Counter",
  summary: "A counter with increment, decrement and reset that remembers its value.",
  features: ["Increment", "Decrement", "Reset", "Persist value in localStorage"],
  uiElements: [
    { id: "count", element: "output", purpose: "Shows the current value" },
    { id: "inc-button", element: "button", purpose: "Adds one" },
    { id: "dec-button", element: "button", purpose: "Subtracts one" },
    { id: "reset-button", element: "button", purpose: "Sets the value to zero" },
  ],
  acceptanceCriteria: [
    "Clicking #inc-button increases #count by 1",
    "Clicking #dec-button decreases #count by 1",
    "Clicking #reset-button sets #count to 0",
    "The value survives a page reload via localStorage",
  ],
  fileNotes: { html: "Single card layout", css: "Centered card, large number", js: "State in one variable, render()" },
};

const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Click Counter</title>
  <link rel="stylesheet" href="style.css">
  <script src="app.js" defer></script>
</head>
<body>
  <main class="card">
    <h1>Click Counter</h1>
    <output id="count">0</output>
    <div class="row">
      <button id="dec-button" aria-label="Decrease">−</button>
      <button id="reset-button">Reset</button>
      <button id="inc-button" aria-label="Increase">+</button>
    </div>
  </main>
</body>
</html>`;

const css = `body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; }
.card { background: #1e293b; padding: 2rem 3rem; border-radius: 1rem; text-align: center; box-shadow: 0 10px 30px rgba(0,0,0,.4); }
output { display: block; font-size: 4rem; font-weight: 700; margin: 1rem 0; }
.row { display: flex; gap: .75rem; justify-content: center; }
button { font-size: 1.25rem; padding: .5rem 1rem; border-radius: .5rem; border: 0; background: #6366f1; color: white; cursor: pointer; }
button:focus-visible { outline: 3px solid #a5b4fc; }`;

const goodJs = `const KEY = "shipit-counter";
let value = Number(localStorage.getItem(KEY)) || 0;
const countEl = document.getElementById("count");
function render() { countEl.textContent = value; localStorage.setItem(KEY, String(value)); }
document.getElementById("inc-button").addEventListener("click", () => { value++; render(); });
document.getElementById("dec-button").addEventListener("click", () => { value--; render(); });
document.getElementById("reset-button").addEventListener("click", () => { value = 0; render(); });
render();`;

// Bug: looks up "reset-btn", which doesn't exist.
const buggyJs = goodJs.replace('getElementById("reset-button")', 'getElementById("reset-btn")');

const code = (js: string, notes: string): CodeOutput => ({
  files: [
    { path: "index.html", content: html },
    { path: "style.css", content: css },
    { path: "app.js", content: js },
  ],
  notes,
});

const approved: Review = {
  passed: true,
  criteria: plan.acceptanceCriteria.map((criterion) => ({ criterion, met: true, evidence: "See app.js event listeners" })),
  issues: [],
};

const usage = { promptTokens: 100, completionTokens: 50 };

export class MockProvider implements LLMProvider {
  readonly name = "mock";
  readonly model = "scripted";
  private coderCalls = 0;
  private reviewerCalls = 0;

  async chat(req: ChatRequest): Promise<ChatResponse> {
    await new Promise((r) => setTimeout(r, process.env.NODE_ENV === "test" ? 0 : 300));
    if (req.agent === "planner") return { content: JSON.stringify(plan), toolCalls: [], usage };
    if (req.agent === "coder") {
      this.coderCalls++;
      if (req.responseSchema?.name === "edits") {
        const edits = {
          edits: [{ path: "app.js", find: 'getElementById("reset-btn")', replace: 'getElementById("reset-button")' }],
          notes: "Fixed the reset button id.",
        };
        return { content: JSON.stringify(edits), toolCalls: [], usage };
      }
      const out = this.coderCalls === 1 ? code(buggyJs, "First draft.") : code(goodJs, "Fixed the reset button id.");
      const text = out.files.map((f) => `=== ${f.path} ===\n${f.content}`).join("\n") + `\n=== notes ===\n${out.notes}\n`;
      return { content: text, toolCalls: [], usage };
    }
    // Reviewer: a tool-call conversation. Step 1 runs checks, step 2 submits a verdict.
    this.reviewerCalls++;
    const last = req.messages[req.messages.length - 1];
    if (last.role !== "tool") {
      return {
        content: null,
        toolCalls: [{ id: `call_${this.reviewerCalls}`, type: "function", function: { name: "run_static_checks", arguments: "{}" } }],
        usage,
      };
    }
    const checksFailed = (last.content ?? "").includes("FAIL [blocker]");
    const verdict: Review = checksFailed
      ? {
          passed: false,
          criteria: approved.criteria.map((c, i) => (i === 2 ? { ...c, met: false, evidence: "Reset handler targets a missing id" } : c)),
          issues: [{ severity: "blocker", file: "app.js", description: 'Reset button lookup uses "reset-btn" but the HTML id is "reset-button".' }],
        }
      : approved;
    return {
      content: null,
      toolCalls: [{ id: `call_${this.reviewerCalls}`, type: "function", function: { name: "submit_review", arguments: JSON.stringify(verdict) } }],
      usage,
    };
  }
}
