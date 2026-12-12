import type { CheckResult, GeneratedFile, Plan, Review } from "./schemas";

export type AgentName = "orchestrator" | "planner" | "coder" | "reviewer";

/** Everything the pipeline streams to the browser, one JSON object per line. */
export type PipelineEvent =
  | { type: "run_start"; runId: string; provider: string; model: string; at: number }
  | { type: "agent_start"; agent: AgentName; attempt: number; message: string; at: number }
  | { type: "agent_end"; agent: AgentName; attempt: number; message: string; durationMs: number; at: number }
  | { type: "log"; agent: AgentName; message: string; at: number }
  | { type: "retry"; agent: AgentName; reason: string; at: number }
  | { type: "tool_call"; agent: AgentName; name: string; args: string; result: string; at: number }
  | { type: "plan"; plan: Plan; at: number }
  | { type: "files"; attempt: number; files: GeneratedFile[]; notes: string; at: number }
  | { type: "checks"; attempt: number; results: CheckResult[]; at: number }
  | { type: "review"; attempt: number; review: Review; at: number }
  | { type: "done"; result: RunResult; at: number }
  | { type: "error"; message: string; at: number };

export interface AgentUsage {
  calls: number;
  promptTokens: number;
  completionTokens: number;
}

export interface RunResult {
  runId: string;
  passed: boolean;
  attempts: number;
  plan: Plan;
  files: GeneratedFile[];
  review: Review | null;
  checks: CheckResult[];
  durationMs: number;
  usage: Record<string, AgentUsage>;
}

export type Emit = (event: PipelineEvent) => void;

/** Helper so callers don't repeat `at: Date.now()` everywhere. */
export type EventInput = PipelineEvent extends infer E ? (E extends PipelineEvent ? Omit<E, "at"> : never) : never;
