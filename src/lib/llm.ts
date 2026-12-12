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
  /** Called before each transient-error retry (429, 5xx, network). */
  onRetry?: (info: { attempt: number; delayMs: number; error: Error }) => void;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
}

export interface ChatResponse {
  content: string | null;
  toolCalls: ToolCall[];
  usage: Usage;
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
  model: string;
  extraHeaders?: Record<string, string>;
  extraBody?: Record<string, unknown>;
}

export class OpenAICompatibleProvider implements LLMProvider {
  readonly name: string;
  readonly model: string;

  constructor(private readonly cfg: OpenAICompatibleConfig) {
    this.name = cfg.name;
    this.model = cfg.model;
  }

  chat(req: ChatRequest): Promise<ChatResponse> {
    return withRetry(() => this.chatOnce(req), { onRetry: req.onRetry });
  }

  private async chatOnce(req: ChatRequest): Promise<ChatResponse> {
    const body: Record<string, unknown> = {
      model: this.cfg.model,
      messages: req.messages,
      temperature: req.temperature ?? 0.2,
      max_completion_tokens: req.maxTokens ?? 8192,
      ...this.cfg.extraBody,
    };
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
      const error = new LLMError(
        `${this.name} returned ${res.status}: ${text.slice(0, 300)}`,
        res.status,
        RETRYABLE_STATUS.has(res.status),
      );
      const retryAfter = Number(res.headers.get("retry-after"));
      if (Number.isFinite(retryAfter) && retryAfter > 0) {
        (error as LLMError & { retryAfterMs?: number }).retryAfterMs = retryAfter * 1000;
      }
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
    chain.push(
      new OpenAICompatibleProvider({
        name: "groq",
        baseUrl: "https://api.groq.com/openai/v1",
        apiKey: env.GROQ_API_KEY,
        model: env.GROQ_MODEL || DEFAULT_GROQ_MODEL,
      }),
    );
  }
  if (env.OPENROUTER_API_KEY) {
    chain.push(
      new OpenAICompatibleProvider({
        name: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: env.OPENROUTER_API_KEY,
        model: env.OPENROUTER_MODEL || DEFAULT_OPENROUTER_MODEL,
        extraHeaders: { "X-Title": "ShipIt" },
      }),
    );
  }
  if (!chain.length) return null;
  return chain.length === 1 ? chain[0] : new FallbackProvider(chain, onFallback);
}
