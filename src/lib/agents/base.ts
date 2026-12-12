import type { z } from "zod";
import type { ChatRequest, ChatResponse, LLMProvider, Message } from "../llm";
import type { AgentName, AgentUsage, EventInput } from "../events";

export interface AgentContext {
  provider: LLMProvider;
  emit: (event: EventInput) => void;
  usage: Record<string, AgentUsage>;
  signal?: AbortSignal;
}

/** Planning and reviewing run on the fast model; writing code gets the strongest one. */
const FAST_AGENTS = new Set<AgentName>(["planner", "reviewer"]);

export async function callModel(
  ctx: AgentContext,
  agent: AgentName,
  req: Omit<ChatRequest, "agent" | "onRetry" | "onModelSwitch" | "fast">,
): Promise<ChatResponse> {
  if (ctx.signal?.aborted) throw new Error("Run cancelled");
  const res = await ctx.provider.chat({
    ...req,
    agent,
    fast: FAST_AGENTS.has(agent),
    onModelSwitch: ({ from, to }) =>
      ctx.emit({ type: "retry", agent, reason: `${from} hit its rate limit; switching to ${to}.` }),
    onRetry: ({ attempt, delayMs, error }) =>
      ctx.emit({
        type: "retry",
        agent,
        reason: /\b429\b|rate limit/i.test(error.message)
          ? `Free-tier token limit reached on every model. Waiting ${Math.ceil(delayMs / 1000)}s for it to reset (retry ${attempt}).`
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
    const res = await callModel(ctx, agent, {
      messages,
      responseSchema: { name: opts.schemaName, schema: opts.jsonSchema },
      temperature: opts.temperature,
      maxTokens: opts.maxTokens,
    });
    const raw = res.content ?? "";
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      lastError = `Output was not valid JSON: ${(err as Error).message}`;
    }
    if (parsed !== undefined) {
      const result = opts.zod.safeParse(parsed);
      if (result.success) return result.data;
      lastError = result.error.issues.map((iss) => `${iss.path.join(".") || "(root)"}: ${iss.message}`).join("; ");
    }
    if (i < attempts) {
      ctx.emit({ type: "retry", agent, reason: `Output failed validation (${lastError.slice(0, 160)}). Asking the model to fix it.` });
      messages.push(
        { role: "assistant", content: raw.slice(0, 20_000) },
        { role: "user", content: `That output was invalid: ${lastError}\nReturn the complete, corrected JSON object only.` },
      );
    }
  }
  throw new Error(`${agent} produced invalid output after ${attempts} tries: ${lastError}`);
}
