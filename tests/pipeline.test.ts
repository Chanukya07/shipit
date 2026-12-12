import { describe, expect, it } from "vitest";
import { runPipeline } from "@/lib/orchestrator";
import { MockProvider } from "@/lib/mock";
import { reconcile } from "@/lib/agents/reviewer";
import { toFileMap } from "@/lib/checks";
import type { PipelineEvent } from "@/lib/events";
import { runtimeSmokeTest } from "../evals/lib/runtime";

describe("pipeline (mock LLM)", () => {
  it("catches the first draft's bug and self-corrects on attempt 2", async () => {
    const events: PipelineEvent[] = [];
    const result = await runPipeline({ idea: "a click counter", provider: new MockProvider(), emit: (e) => events.push(e) });

    expect(result.passed).toBe(true);
    expect(result.attempts).toBe(2);
    const reviews = events.filter((e) => e.type === "review");
    expect(reviews.map((r) => r.type === "review" && r.review.passed)).toEqual([false, true]);
    expect(events.some((e) => e.type === "tool_call" && e.name === "run_static_checks")).toBe(true);
    expect(events.at(-1)?.type).toBe("done");
    expect(result.usage.coder.calls).toBe(2);

    const runtime = await runtimeSmokeTest(toFileMap(result.files), result.plan);
    expect(runtime.errors).toEqual([]);
    expect(runtime.missingPlannedIds).toEqual([]);
    expect(runtime.buttonsClicked).toBe(3);
  });

  it("stops at the attempt limit and reports failure honestly", async () => {
    const result = await runPipeline({ idea: "a click counter", provider: new MockProvider(), emit: () => {}, maxAttempts: 1 });
    expect(result.passed).toBe(false);
    expect(result.attempts).toBe(1);
  });
});

describe("reconcile", () => {
  it("a failing blocker check overrides an optimistic reviewer", () => {
    const r = reconcile(
      { passed: true, criteria: [], issues: [] },
      [{ name: "js-syntax", passed: false, severity: "blocker", details: "bad" }],
    );
    expect(r.passed).toBe(false);
    expect(r.issues).toHaveLength(1);
  });
});
