import { runCoder, runCoderFix } from "./agents/coder";
import { runPlanner } from "./agents/planner";
import { reconcile, runReviewer } from "./agents/reviewer";
import type { AgentContext } from "./agents/base";
import { blockingFailures, runStaticChecks, toFileMap } from "./checks";
import type { AgentName, AgentUsage, Emit, EventInput, RunResult } from "./events";
import { LLMError, type LLMProvider } from "./llm";
import type { CheckResult, GeneratedFile, Issue, Plan, Review } from "./schemas";

export const MAX_ATTEMPTS = 3;

export interface RunOptions {
  idea: string;
  provider: LLMProvider;
  emit: Emit;
  signal?: AbortSignal;
  maxAttempts?: number;
  /** Skip planning and go straight to a fix pass (used for "fix runtime errors"). */
  repair?: { plan: Plan; files: GeneratedFile[]; issues: Issue[] };
  /** Epoch ms by which the run must end (serverless time limit). */
  deadline?: number;
}

/** A fix round needs time for a coder call and a review; don't start one without it. */
const MIN_ROUND_MS = 75_000;

const isRateLimit = (err: unknown) => err instanceof LLMError && (err.status === 429 || err.status === 413);
/** Errors a review can survive by falling back to the deterministic checks. */
const isRecoverable = (err: unknown) =>
  isRateLimit(err) || (err instanceof LLMError && err.status === 400 && /tool_use_failed|json_validate_failed|Failed to/i.test(err.message));

/**
 * The orchestrator: Planner -> Coder -> (static checks + Reviewer) -> Coder fix -> ...
 * It loops until the reviewer approves and no blocking check fails, or attempts run out.
 */
export async function runPipeline(opts: RunOptions): Promise<RunResult> {
  const started = Date.now();
  const runId = Math.random().toString(36).slice(2, 10);
  const usage: Record<string, AgentUsage> = {};
  const emit = (e: EventInput) => opts.emit({ ...e, at: Date.now() } as Parameters<Emit>[0]);
  const ctx: AgentContext = { provider: opts.provider, emit, usage, signal: opts.signal, deadline: opts.deadline };
  const maxAttempts = opts.maxAttempts ?? MAX_ATTEMPTS;

  const step = async <T>(agent: AgentName, attempt: number, start: string, fn: () => Promise<T>, end: (v: T) => string) => {
    emit({ type: "agent_start", agent, attempt, message: start });
    const t0 = Date.now();
    const value = await fn();
    emit({ type: "agent_end", agent, attempt, message: end(value), durationMs: Date.now() - t0 });
    return value;
  };

  emit({ type: "run_start", runId, provider: opts.provider.name, model: opts.provider.model });

  let plan: Plan;
  if (opts.repair) {
    plan = opts.repair.plan;
    emit({ type: "log", agent: "orchestrator", message: `Repair run: ${opts.repair.issues.length} reported problem(s).` });
  } else {
    plan = await step("planner", 1, "Turning the idea into a spec", () => runPlanner(ctx, opts.idea), (p) =>
      `Planned "${p.appName}": ${p.features.length} features, ${p.uiElements.length} UI elements, ${p.acceptanceCriteria.length} acceptance criteria`,
    );
  }
  emit({ type: "plan", plan });

  let files: GeneratedFile[] = opts.repair?.files ?? [];
  let issues: Issue[] = opts.repair?.issues ?? [];
  let checks: CheckResult[] = [];
  let review: Review | null = null;
  let attempt = 0;

  while (attempt < maxAttempts) {
    const fixing = files.length > 0;
    if (fixing && review && opts.deadline && opts.deadline - Date.now() < MIN_ROUND_MS) {
      emit({ type: "log", agent: "orchestrator", message: "Not enough time left for another fix round; showing the best version." });
      break;
    }
    attempt++;
    let code;
    try {
      code = await step(
        "coder",
        attempt,
        fixing ? `Fixing ${issues.length} problem(s)` : "Writing index.html, style.css and app.js",
        () => (fixing ? runCoderFix(ctx, plan, files, issues) : runCoder(ctx, plan)),
        (c) => `Wrote ${c.files.map((f) => `${f.path} (${f.content.split("\n").length} lines)`).join(", ")}`,
      );
    } catch (err) {
      // A fix round that can't get tokens shouldn't throw away a working first version.
      if (!(fixing && review && isRateLimit(err))) throw err;
      attempt--;
      emit({ type: "log", agent: "orchestrator", message: "Free-tier tokens ran out before the fix round; showing the best version so far." });
      break;
    }
    files = code.files;
    emit({ type: "files", attempt, files, notes: code.notes });

    const fileMap = toFileMap(files);
    checks = runStaticChecks(fileMap, plan);
    emit({ type: "checks", attempt, results: checks });

    review = await step(
      "reviewer",
      attempt,
      "Inspecting the code against the spec",
      async () => {
        try {
          return await runReviewer(ctx, plan, fileMap, checks);
        } catch (err) {
          if (!isRecoverable(err)) throw err;
          // Out of tokens or malformed tool calls: fall back to the deterministic checks instead of failing the run.
          emit({
            type: "log",
            agent: "reviewer",
            message: isRateLimit(err)
              ? "Out of free-tier tokens; using the static checks as the verdict this round."
              : "The reviewer's tool calls kept failing; using the static checks as the verdict this round.",
          });
          return reconcile({ passed: true, criteria: [], issues: [] }, checks);
        }
      },
      (r) => (r.passed ? "Approved" : `Requested changes: ${r.issues.filter((i) => i.severity === "blocker").length} blocker(s)`),
    );
    emit({ type: "review", attempt, review });

    const blockers = review.issues.filter((i) => i.severity === "blocker");
    if (review.passed && blockingFailures(checks).length === 0) break;
    if (attempt < maxAttempts) {
      emit({ type: "log", agent: "orchestrator", message: `Attempt ${attempt} not approved. Sending ${blockers.length} blocker(s) back to the coder.` });
    }
    // Only blockers go back to the coder; minor polish isn't worth another round trip.
    issues = blockers.length ? blockers : review.issues;
  }

  const passed = Boolean(review?.passed) && blockingFailures(checks).length === 0;
  emit({
    type: "log",
    agent: "orchestrator",
    message: passed ? `Shipped after ${attempt} attempt(s).` : `Stopped after ${attempt} attempt(s) with open issues; showing the best version.`,
  });

  const result: RunResult = { runId, passed, attempts: attempt, plan, files, review, checks, durationMs: Date.now() - started, usage };
  emit({ type: "done", result });
  return result;
}
