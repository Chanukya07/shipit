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
  /** Epoch ms after which the call gives up rather than waiting for rate limits. */
  deadline?: number;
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
  /** Model rotation order. When one model is out of tokens, the next is tried. */
  models: string[];
  /** Model used first for light work (planning, reviewing). Defaults to the second model. */
  fastModel?: string;
  extraHeaders?: Record<string, string>;
  /** Groq gpt-oss models accept reasoning_effort; lower effort = fewer tokens per minute. */
  reasoningEffort?: "low" | "medium" | "high";
  /**
   * Tokens per minute each model allows (Groq free tier: 8,000). Groq rejects a request whose
   * prompt + max_completion_tokens exceeds it, so completions are capped to fit.
   */
  tokensPerMinute?: number;
  /** Shared rate-limit state. Defaults to one per process, so later runs know what earlier runs used. */
  budget?: TokenBudget;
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

/** Rough token count (about 3.5 characters per token) for budgeting before a request is sent. */
export function estimateTokens(req: Pick<ChatRequest, "messages" | "tools" | "responseSchema">): number {
  let chars = 0;
  for (const m of req.messages) {
    chars += (m.content?.length ?? 0) + 12;
    if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  }
  if (req.tools?.length) chars += JSON.stringify(req.tools).length;
  if (req.responseSchema) chars += JSON.stringify(req.responseSchema.schema).length;
  return Math.ceil(chars / 3.5);
}

interface ModelState {
  /** Tokens left in the current minute when last observed. */
  remaining?: number;
  observedAt?: number;
  /** Don't call this model before this time (after a 429). */
  blockedUntil?: number;
  daily?: boolean;
  /** The model doesn't exist or can't serve this request; skip it for good. */
  broken?: boolean;
}

/**
 * Tracks each model's token-per-minute budget from Groq's x-ratelimit-* headers,
 * so calls wait for tokens to refill instead of running into 429s.
 */
export class TokenBudget {
  private readonly state = new Map<string, ModelState>();

  get(model: string): ModelState {
    let s = this.state.get(model);
    if (!s) this.state.set(model, (s = {}));
    return s;
  }

  observe(model: string, headers: Headers, now = Date.now()) {
    const remaining = Number(headers.get("x-ratelimit-remaining-tokens"));
    if (headers.get("x-ratelimit-remaining-tokens") !== null && Number.isFinite(remaining)) {
      const s = this.get(model);
      s.remaining = remaining;
      s.observedAt = now;
    }
  }

  block(model: string, ms: number, daily: boolean, now = Date.now()) {
    const s = this.get(model);
    s.blockedUntil = now + ms;
    s.daily = daily;
    s.remaining = 0;
    s.observedAt = now;
  }

  markBroken(model: string) {
    this.get(model).broken = true;
  }

  /** How long to wait before `need` tokens are available on this model (0 = go now). */
  waitMs(model: string, need: number, tpm: number, now = Date.now()): number {
    const s = this.get(model);
    if (s.broken) return Infinity;
    let wait = 0;
    if (s.blockedUntil && s.blockedUntil > now) wait = s.blockedUntil - now;
    if (s.remaining !== undefined && s.observedAt !== undefined && !s.daily) {
      const from = Math.max(now + wait, s.observedAt);
      // Groq refills the per-minute bucket continuously.
      const refilled = Math.min(tpm, s.remaining + ((from - s.observedAt) * tpm) / 60_000);
      if (refilled < need) wait = from - now + Math.ceil(((need - refilled) * 60_000) / tpm);
    }
    return wait;
  }

  isDaily(model: string, now = Date.now()) {
    const s = this.get(model);
    return Boolean(s.daily && s.blockedUntil && s.blockedUntil > now);
  }
}

const sharedBudgets = new Map<string, TokenBudget>();
function sharedBudget(name: string) {
  let b = sharedBudgets.get(name);
  if (!b) sharedBudgets.set(name, (b = new TokenBudget()));
  return b;
}

const MODEL_GONE =
  /model_not_found|model_decommissioned|does not exist|decommissioned|not supported|unknown model|do not have access|model_permission|blocked at the organization/i;
/** The model produced malformed JSON or tool arguments. Sampling again usually fixes it. */
const BAD_GENERATION = /tool_use_failed|json_validate_failed|Failed to generate JSON|Failed to parse tool call/i;
const DAILY = /per day|\b(TPD|RPD)\b/;

export class OpenAICompatibleProvider implements LLMProvider {
  readonly name: string;
  readonly model: string;
  private readonly budget: TokenBudget;
  private readonly tpm: number;

  constructor(private readonly cfg: OpenAICompatibleConfig) {
    if (!cfg.models.length) throw new Error("at least one model is required");
    this.name = cfg.name;
    this.model = cfg.models[0];
    this.budget = cfg.budget ?? sharedBudget(cfg.name);
    this.tpm = cfg.tokensPerMinute ?? Infinity;
  }

  /** Strong model first for code, fast model first for planning and review; the rest follow as fallbacks. */
  modelOrder(fast: boolean): string[] {
    const first = fast ? (this.cfg.fastModel ?? this.cfg.models[1] ?? this.cfg.models[0]) : this.cfg.models[0];
    return [first, ...this.cfg.models.filter((m) => m !== first)];
  }

  /** Caps the completion so prompt + completion fits the per-minute limit. */
  private completionBudget(promptTokens: number, wanted: number): number {
    if (!Number.isFinite(this.tpm)) return wanted;
    return Math.max(512, Math.min(wanted, this.tpm - promptTokens - 200));
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const order = this.modelOrder(Boolean(req.fast));
    const deadline = req.deadline ?? Infinity;
    const prompt = estimateTokens(req);
    let maxTokens = this.completionBudget(prompt, req.maxTokens ?? 8192);
    let last: string | undefined;
    let lastError: LLMError | undefined;
    let waits = 0;
    let transient = 0;
    let badGenerations = 0;

    for (let round = 0; round < 20; round++) {
      const need = prompt + maxTokens;
      const now = Date.now();
      const waitsByModel = order.map((m) => this.budget.waitMs(m, need, this.tpm, now));
      const shortest = Math.min(...waitsByModel);

      if (shortest === Infinity) {
        throw lastError ?? new LLMError(`${this.name}: no usable model (${order.join(", ")})`, 400, false);
      }
      if (shortest > 0) {
        const daily = order.every((m) => this.budget.isDaily(m, now) || this.budget.get(m).broken);
        if (daily) {
          throw new LLMError(
            `${this.name}: daily token limit reached on every model (${order.join(", ")}). It resets in about ${Math.ceil(shortest / 60_000)} min.`,
            429,
            false,
          );
        }
        if (now + shortest > deadline) {
          throw new LLMError(`${this.name}: rate limited and out of time (needs ${Math.ceil(shortest / 1000)}s more)`, 429, false);
        }
        waits++;
        req.onRetry?.({
          attempt: waits,
          delayMs: shortest,
          error: new LLMError(`429 rate limit: waiting for tokens to refill`, 429, true),
        });
        await sleep(shortest + 150);
        continue;
      }

      const model = order[waitsByModel.indexOf(0)];
      if (last && model !== last) req.onModelSwitch?.({ from: last, to: model });
      last = model;
      try {
        return await this.chatOnce(req, model, maxTokens);
      } catch (err) {
        if (!(err instanceof LLMError)) throw err;
        lastError = err;
        const retryAfter = (err as RateLimitedError).retryAfterMs;
        if (err.status === 429) {
          const daily = DAILY.test(err.message);
          this.budget.block(model, retryAfter ?? (daily ? 3_600_000 : 10_000), daily);
          continue;
        }
        if (err.status === 413) {
          // Too large for the per-minute limit: ask for a shorter completion.
          if (maxTokens <= 512) throw err;
          maxTokens = Math.max(512, Math.floor(maxTokens * 0.6));
          continue;
        }
        if ((err.status === 400 || err.status === 403 || err.status === 404) && MODEL_GONE.test(err.message)) {
          this.budget.markBroken(model);
          continue;
        }
        if (err.status === 400 && BAD_GENERATION.test(err.message) && ++badGenerations <= 2) continue;
        if (!err.retryable || ++transient > 3) throw err;
        const delayMs = Math.min(8000, 800 * 2 ** (transient - 1));
        if (Date.now() + delayMs > deadline) throw err;
        req.onRetry?.({ attempt: transient, delayMs, error: err });
        await sleep(delayMs);
      }
    }
    throw lastError ?? new LLMError(`${this.name}: gave up after repeated rate limits`, 429, false);
  }

  private async chatOnce(req: ChatRequest, model: string, maxTokens: number): Promise<ChatResponse> {
    const body: Record<string, unknown> = {
      model,
      messages: req.messages,
      temperature: req.temperature ?? 0.2,
      max_completion_tokens: maxTokens,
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

    this.budget.observe(model, res.headers);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const error: RateLimitedError = new LLMError(
        `${this.name} (${model}) returned ${res.status}: ${text.slice(0, 400)}`,
        res.status,
        RETRYABLE_STATUS.has(res.status),
      );
      error.retryAfterMs =
        parseDurationMs(res.headers.get("retry-after")) ??
        parseDurationMs(text.match(/try again in ([\dhms.]+)/i)?.[1] ?? null) ??
        parseDurationMs(res.headers.get("x-ratelimit-reset-tokens"));
      console.error(`[llm] ${error.message}`);
      throw error;
    }

    const json = (await res.json()) as {
      choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] }; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const choice = json.choices?.[0];
    const message = choice?.message;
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
        tokensPerMinute: Number(env.GROQ_TPM_LIMIT) || 8000,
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
