/**
 * Provider-agnostic LLM client.
 *
 * Groq and OpenRouter both expose an OpenAI-compatible Chat Completions API,
 * so one small fetch-based client covers both. No SDK needed.
 */

export type Role = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface Message {
  role: Role;
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatRequest {
  /** Short label used for logging and by the mock provider. */
  agent: string;
  messages: Message[];
  tools?: ToolDefinition[];
  /** Strict JSON-schema structured output. Cannot be combined with tools on Groq. */
  responseSchema?: { name: string; schema: Record<string, unknown> };
  temperature?: number;
  maxTokens?: number;
  /** Prefer the provider's fast model (planning, reviewing). */
  fast?: boolean;
  /** Called before each transient-error retry (429, 5xx, network). */
  onRetry?: (info: { attempt: number; delayMs: number; error: Error }) => void;
  /** Called when a rate-limited model is swapped for the next one. */
  onModelSwitch?: (info: { from: string; to: string }) => void;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
}

export interface ChatResponse {
  content: string | null;
  toolCalls: ToolCall[];
  usage: Usage;
  /** The model that actually answered (may differ after a rate-limit switch). */
  model?: string;
}

export interface LLMProvider {
  name: string;
  model: string;
  chat(req: ChatRequest): Promise<ChatResponse>;
}

export class LLMError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = "LLMError";
  }
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  onRetry?: (info: { attempt: number; delayMs: number; error: Error }) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Exponential backoff with jitter, honouring Retry-After when the server sends it. */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = opts.attempts ?? 3;
  const base = opts.baseDelayMs ?? 800;
  const max = opts.maxDelayMs ?? 8000;
  let lastError: Error = new Error("unknown error");
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      const retryable = err instanceof LLMError ? err.retryable : true; // network errors are retryable
      if (!retryable || attempt === attempts) break;
      const retryAfter = (err as { retryAfterMs?: number }).retryAfterMs;
      const delayMs = Math.min(max, retryAfter ?? base * 2 ** (attempt - 1) + Math.random() * 250);
      opts.onRetry?.({ attempt, delayMs, error: lastError });
      await sleep(delayMs);
    }
  }
  throw lastError;
}

interface OpenAICompatibleConfig {
  name: string;
  baseUrl: string;
  apiKey: string;
  /** Model rotation order. On a rate limit (429) the next model is tried at once. */
  models: string[];
  /** Model used first for light work (planning, reviewing). Defaults to the second model. */
  fastModel?: string;
  extraHeaders?: Record<string, string>;
  /** Groq gpt-oss models accept reasoning_effort; lower effort = fewer tokens per minute. */
  reasoningEffort?: "low" | "medium" | "high";
}

/** Parses Groq-style durations such as "7.66s", "1m2.5s" or "250ms". */
export function parseDurationMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const asNumber = Number(value);
  if (Number.isFinite(asNumber)) return asNumber * 1000;
  let total = 0;
  let matched = false;
  for (const m of value.matchAll(/([\d.]+)(ms|h|m|s)/g)) {
    matched = true;
    const n = Number(m[1]);
    total += m[2] === "ms" ? n : m[2] === "s" ? n * 1000 : m[2] === "m" ? n * 60_000 : n * 3_600_000;
  }
  return matched ? total : undefined;
}

type RateLimitedError = LLMError & { retryAfterMs?: number };

export class OpenAICompatibleProvider implements LLMProvider {
  readonly name: string;
  readonly model: string;

  constructor(private readonly cfg: OpenAICompatibleConfig) {
    if (!cfg.models.length) throw new Error("at least one model is required");
    this.name = cfg.name;
    this.model = cfg.models[0];
  }

  /** Strong model first for code, fast model first for planning and review; the rest follow as fallbacks. */
  modelOrder(fast: boolean): string[] {
    const first = fast ? (this.cfg.fastModel ?? this.cfg.models[1] ?? this.cfg.models[0]) : this.cfg.models[0];
    return [first, ...this.cfg.models.filter((m) => m !== first)];
  }

  chat(req: ChatRequest): Promise<ChatResponse> {
    // Rate limits on free tiers are per model, so rotate models before waiting.
    return withRetry(
      async () => {
        const order = this.modelOrder(Boolean(req.fast));
        let shortestWait: number | undefined;
        let lastError: LLMError | undefined;
        for (let i = 0; i < order.length; i++) {
          try {
            return await this.chatOnce(req, order[i]);
          } catch (err) {
            if (!(err instanceof LLMError) || err.status !== 429) throw err;
            lastError = err;
            const wait = (err as RateLimitedError).retryAfterMs;
            if (wait !== undefined) shortestWait = Math.min(shortestWait ?? Infinity, wait);
            if (order[i + 1]) req.onModelSwitch?.({ from: order[i], to: order[i + 1] });
          }
        }
        const error: RateLimitedError = new LLMError(
          `rate limited on every model (${order.join(", ")}): ${lastError?.message ?? ""}`,
          429,
          true,
        );
        error.retryAfterMs = shortestWait;
        throw error;
      },
      { onRetry: req.onRetry, attempts: 5, maxDelayMs: 45_000 },
    );
  }

  private async chatOnce(req: ChatRequest, model: string): Promise<ChatResponse> {
    const body: Record<string, unknown> = {
      model,
      messages: req.messages,
      temperature: req.temperature ?? 0.2,
      max_completion_tokens: req.maxTokens ?? 8192,
    };
    if (this.cfg.reasoningEffort && model.startsWith("openai/gpt-oss")) {
      body.reasoning_effort = this.cfg.reasoningEffort;
    }
    if (req.tools?.length) {
      body.tools = req.tools;
      body.tool_choice = "auto";
    }
    if (req.responseSchema) {
      body.response_format = {
        type: "json_schema",
        json_schema: { name: req.responseSchema.name, strict: true, schema: req.responseSchema.schema },
      };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120_000);
    let res: Response;
    try {
      res = await fetch(`${this.cfg.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.cfg.apiKey}`,
          ...this.cfg.extraHeaders,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      throw new LLMError(`${this.name} request failed: ${(err as Error).message}`, undefined, true);
    } finally {
      clearTimeout(timeout);
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const error: RateLimitedError = new LLMError(
        `${this.name} (${model}) returned ${res.status}: ${text.slice(0, 300)}`,
        res.status,
        RETRYABLE_STATUS.has(res.status),
      );
      error.retryAfterMs =
        parseDurationMs(res.headers.get("retry-after")) ?? parseDurationMs(res.headers.get("x-ratelimit-reset-tokens"));
      throw error;
    }

    const json = (await res.json()) as {
      choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const message = json.choices?.[0]?.message;
    if (!message) throw new LLMError(`${this.name} returned no choices`, undefined, true);
    return {
      content: message.content ?? null,
      toolCalls: message.tool_calls ?? [],
      usage: {
        promptTokens: json.usage?.prompt_tokens ?? 0,
        completionTokens: json.usage?.completion_tokens ?? 0,
      },
      model,
    };
  }
}

/** Tries each provider in order; moves on only when one fails after its own retries. */
export class FallbackProvider implements LLMProvider {
  constructor(
    private readonly providers: LLMProvider[],
    private readonly onFallback?: (from: LLMProvider, to: LLMProvider, error: Error) => void,
  ) {
    if (!providers.length) throw new Error("FallbackProvider needs at least one provider");
  }
  get name() {
    return this.providers.map((p) => p.name).join(" → ");
  }
  get model() {
    return this.providers[0].model;
  }
  async chat(req: ChatRequest): Promise<ChatResponse> {
    let lastError: Error = new Error("no provider");
    for (let i = 0; i < this.providers.length; i++) {
      try {
        return await this.providers[i].chat(req);
      } catch (err) {
        lastError = err as Error;
        const next = this.providers[i + 1];
        if (next) this.onFallback?.(this.providers[i], next, lastError);
      }
    }
    throw lastError;
  }
}

export const DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b";
/** Used first by the planner and reviewer, so the coder keeps the big model's token budget. */
export const DEFAULT_GROQ_FAST_MODEL = "openai/gpt-oss-20b";
/** Tried in order when a model hits its per-model rate limit. All support strict structured outputs. */
export const DEFAULT_GROQ_FALLBACKS = ["openai/gpt-oss-20b", "qwen/qwen3.8-27b"];
export const DEFAULT_OPENROUTER_MODEL = "openai/gpt-oss-120b";

export function hasProviderKey(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.GROQ_API_KEY || env.OPENROUTER_API_KEY || env.SHIPIT_MOCK === "1");
}

/** Builds the provider chain from environment variables. Returns null when no key is set. */
export async function createProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  onFallback?: (from: LLMProvider, to: LLMProvider, error: Error) => void,
): Promise<LLMProvider | null> {
  if (env.SHIPIT_MOCK === "1") {
    const { MockProvider } = await import("./mock");
    return new MockProvider();
  }
  const chain: LLMProvider[] = [];
  if (env.GROQ_API_KEY) {
    const primary = env.GROQ_MODEL || DEFAULT_GROQ_MODEL;
    const extra = (env.GROQ_FALLBACK_MODELS ?? DEFAULT_GROQ_FALLBACKS.join(","))
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean);
    chain.push(
      new OpenAICompatibleProvider({
        name: "groq",
        baseUrl: "https://api.groq.com/openai/v1",
        apiKey: env.GROQ_API_KEY,
        models: [...new Set([primary, ...extra])],
        fastModel: env.GROQ_FAST_MODEL || DEFAULT_GROQ_FAST_MODEL,
        reasoningEffort: (env.GROQ_REASONING_EFFORT as "low" | "medium" | "high") || "low",
      }),
    );
  }
  if (env.OPENROUTER_API_KEY) {
    chain.push(
      new OpenAICompatibleProvider({
        name: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: env.OPENROUTER_API_KEY,
        models: [env.OPENROUTER_MODEL || DEFAULT_OPENROUTER_MODEL],
        extraHeaders: { "X-Title": "ShipIt" },
      }),
    );
  }
  if (!chain.length) return null;
  return chain.length === 1 ? chain[0] : new FallbackProvider(chain, onFallback);
}
