import type { z } from "zod";
import { LLMError, type ChatRequest, type ChatResponse, type LLMProvider, type Message } from "../llm";
import type { AgentName, AgentUsage, EventInput } from "../events";

export interface AgentContext {
  provider: LLMProvider;
  emit: (event: EventInput) => void;
  usage: Record<string, AgentUsage>;
  signal?: AbortSignal;
  /** Epoch ms by which the run must finish (the serverless time limit). */
  deadline?: number;
}

/** Planning and reviewing run on the fast model; writing code gets the strongest one. */
const FAST_AGENTS = new Set<AgentName>(["planner", "reviewer"]);

export async function callModel(
  ctx: AgentContext,
  agent: AgentName,
  req: Omit<ChatRequest, "agent" | "onRetry" | "onModelSwitch" | "fast" | "deadline">,
): Promise<ChatResponse> {
  if (ctx.signal?.aborted) throw new Error("Run cancelled");
  const res = await ctx.provider.chat({
    ...req,
    agent,
    fast: FAST_AGENTS.has(agent),
    deadline: ctx.deadline,
    onModelSwitch: ({ from, to }) =>
      ctx.emit({ type: "retry", agent, reason: `${from} is out of free-tier tokens for now; switching to ${to}.` }),
    onRetry: ({ attempt, delayMs, error }) =>
      ctx.emit({
        type: "retry",
        agent,
        reason: /\b429\b|rate limit/i.test(error.message)
          ? `Pacing for Groq's free tier: waiting ${Math.ceil(delayMs / 1000)}s for tokens to refill.`
          : `Model call failed (${error.message.slice(0, 120)}). Retry ${attempt} in ${Math.ceil(delayMs / 1000)}s.`,
      }),
  });
  const u = (ctx.usage[agent] ??= { calls: 0, promptTokens: 0, completionTokens: 0 });
  u.calls++;
  u.promptTokens += res.usage.promptTokens;
  u.completionTokens += res.usage.completionTokens;
  return res;
}

/**
 * Structured output with self-correction: if the model's JSON fails our Zod
 * validation, the error is fed back and the model gets one more chance.
 */
export async function generateObject<T>(
  ctx: AgentContext,
  agent: AgentName,
  opts: {
    system: string;
    user: string;
    schemaName: string;
    jsonSchema: Record<string, unknown>;
    zod: z.ZodType<T>;
    temperature?: number;
    maxTokens?: number;
    validationAttempts?: number;
  },
): Promise<T> {
  const messages: Message[] = [
    { role: "system", content: opts.system },
    { role: "user", content: opts.user },
  ];
  const attempts = opts.validationAttempts ?? 2;
  let lastError = "";
  for (let i = 1; i <= attempts; i++) {
    let raw = "";
    let parsed: unknown;
    try {
      const res = await callModel(ctx, agent, {
        messages,
        responseSchema: { name: opts.schemaName, schema: opts.jsonSchema },
        temperature: opts.temperature,
        maxTokens: opts.maxTokens,
      });
      raw = res.content ?? "";
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        lastError = `Output was not valid JSON: ${(err as Error).message}`;
      }
    } catch (err) {
      // Groq rejects a generation that breaks the schema (json_validate_failed); that's worth another try.
      if (!(err instanceof LLMError && err.status === 400 && /json_validate_failed|Failed to generate JSON/i.test(err.message))) throw err;
      lastError = "the model's JSON did not match the schema";
    }
    if (parsed !== undefined) {
      const result = opts.zod.safeParse(parsed);
      if (result.success) return result.data;
      lastError = result.error.issues.map((iss) => `${iss.path.join(".") || "(root)"}: ${iss.message}`).join("; ");
    }
    if (i < attempts) {
      ctx.emit({ type: "retry", agent, reason: `Output failed validation (${lastError.slice(0, 160)}). Asking the model to fix it.` });
      if (raw.length <= 4_000) {
        messages.push(
          { role: "assistant", content: raw },
          { role: "user", content: `That output was invalid: ${lastError}\nReturn the complete, corrected JSON object only.` },
        );
      } else {
        // Resending a long broken answer would blow the per-minute token budget; ask again, shorter.
        messages.splice(2);
        messages.push({
          role: "user",
          content: `Your previous answer was invalid (${lastError.slice(0, 200)}), probably because it ran too long. Answer again, more compactly.`,
        });
      }
    }
  }
  throw new Error(`${agent} produced invalid output after ${attempts} tries: ${lastError}`);
}
