import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAICompatibleProvider, TokenBudget, estimateTokens, parseDurationMs } from "@/lib/llm";
import { applyEdits } from "@/lib/agents/coder";

const ok = (model: string, remaining?: number) =>
  new Response(JSON.stringify({ choices: [{ message: { content: `from ${model}` } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), {
    status: 200,
    headers: remaining === undefined ? {} : { "x-ratelimit-remaining-tokens": String(remaining) },
  });
const limited = (msg = "Rate limit reached on tokens per minute (TPM)", wait = "0.01") =>
  new Response(JSON.stringify({ error: { message: msg } }), { status: 429, headers: { "retry-after": wait } });

afterEach(() => vi.unstubAllGlobals());

const bodyOf = (init: RequestInit) => JSON.parse(String(init.body)) as { model: string; max_completion_tokens: number };

describe("parseDurationMs", () => {
  it("reads Groq reset formats", () => {
    expect(parseDurationMs("7.5s")).toBe(7500);
    expect(parseDurationMs("1m2s")).toBe(62_000);
    expect(parseDurationMs("250ms")).toBe(250);
    expect(parseDurationMs("3")).toBe(3000);
    expect(parseDurationMs(null)).toBeUndefined();
  });
});

describe("model rotation", () => {
  const provider = (tpm?: number) =>
    new OpenAICompatibleProvider({
      name: "groq",
      baseUrl: "https://x",
      apiKey: "k",
      models: ["big", "small", "other"],
      fastModel: "small",
      tokensPerMinute: tpm,
      budget: new TokenBudget(),
    });

  it("switches to the next model on a 429 without waiting", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const { model } = bodyOf(init);
      seen.push(model);
      return model === "big" ? limited("x", "30") : ok(model);
    });
    const switches: string[] = [];
    const res = await provider().chat({ agent: "coder", messages: [], onModelSwitch: (s) => switches.push(`${s.from}->${s.to}`) });
    expect(res.content).toBe("from small");
    expect(seen).toEqual(["big", "small"]);
    expect(switches).toEqual(["big->small"]);
  });

  it("starts fast agents on the fast model", async () => {
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => ok(bodyOf(init).model));
    expect((await provider().chat({ agent: "reviewer", messages: [], fast: true })).model).toBe("small");
  });

  it("waits for tokens to refill when every model is limited", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      calls++;
      return calls <= 3 ? limited() : ok(bodyOf(init).model);
    });
    const retries: number[] = [];
    const res = await provider().chat({ agent: "coder", messages: [], onRetry: (r) => retries.push(r.attempt) });
    expect(res.model).toBe("big");
    expect(retries).toEqual([1]);
  });

  it("caps the completion so prompt + completion fits the per-minute limit", async () => {
    let max = 0;
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      max = bodyOf(init).max_completion_tokens;
      return ok("big");
    });
    const messages = [{ role: "user" as const, content: "x".repeat(7000) }];
    await provider(8000).chat({ agent: "coder", messages, maxTokens: 12_000 });
    expect(max).toBe(8000 - estimateTokens({ messages }) - 200);
  });

  it("shrinks the completion after a 413", async () => {
    const maxes: number[] = [];
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      maxes.push(bodyOf(init).max_completion_tokens);
      return maxes.length === 1 ? new Response("Request too large", { status: 413 }) : ok("big");
    });
    await provider().chat({ agent: "coder", messages: [], maxTokens: 5000 });
    expect(maxes).toEqual([5000, 3000]);
  });

  it("skips a model that doesn't exist", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      const { model } = bodyOf(init);
      seen.push(model);
      return model === "big" ? new Response('{"error":{"code":"model_not_found"}}', { status: 404 }) : ok(model);
    });
    expect((await provider().chat({ agent: "coder", messages: [] })).model).toBe("small");
  });

  it("gives up with a clear error when every model's daily limit is used", async () => {
    vi.stubGlobal("fetch", async () => limited("Rate limit reached on tokens per day (TPD)", "600"));
    await expect(provider().chat({ agent: "coder", messages: [] })).rejects.toThrow(/daily token limit/);
  });

  it("paces calls from the remaining-tokens header instead of hitting a 429", async () => {
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => ok(bodyOf(init).model, 100));
    const p = provider(8000);
    await p.chat({ agent: "coder", messages: [], maxTokens: 1000 });
    // big now has ~100 tokens left, so the next call goes to small at once.
    expect((await p.chat({ agent: "coder", messages: [], maxTokens: 1000 })).model).toBe("small");
  });

  it("stops waiting at the deadline", async () => {
    vi.stubGlobal("fetch", async () => limited("TPM", "60"));
    await expect(provider().chat({ agent: "coder", messages: [], deadline: Date.now() + 1000 })).rejects.toThrow(/out of time/);
  });
});

describe("applyEdits", () => {
  const files = [{ path: "app.js" as const, content: "const a = 1;\nconst  b =  2;\n" }];
  it("applies exact and whitespace-insensitive edits and reports misses", () => {
    const r = applyEdits(files, [
      { path: "app.js", find: "const a = 1;", replace: "const a = 3;" },
      { path: "app.js", find: "const b = 2;", replace: "const b = 4;" },
      { path: "app.js", find: "nope", replace: "x" },
      { path: "app.js", find: "", replace: "console.log(a);" },
    ]);
    expect(r.files[0].content).toBe("const a = 3;\nconst b = 4;\nconsole.log(a);\n");
    expect(r.applied).toBe(3);
    expect(r.failed).toEqual([{ path: "app.js", find: "nope" }]);
  });
});

describe("parseFileBlocks", () => {
  it("reads the coder's plain-text file blocks", async () => {
    const { parseFileBlocks } = await import("@/lib/agents/coder");
    const out = parseFileBlocks("=== index.html ===\n<p>hi</p>\n=== style.css ===\np{}\n=== app.js ===\n```js\nlet a = 1;\n```\n=== notes ===\nok\n");
    expect(typeof out).not.toBe("string");
    if (typeof out === "string") return;
    expect(out.files.map((f) => f.content)).toEqual(["<p>hi</p>\n", "p{}\n", "let a = 1;\n"]);
    expect(out.notes).toBe("ok");
    expect(parseFileBlocks("=== index.html ===\n<p>hi</p>")).toMatch(/missing/);
  });
});

describe("provider error handling", () => {
  const p = () => new OpenAICompatibleProvider({ name: "groq", baseUrl: "https://x", apiKey: "k", models: ["a", "b"], budget: new TokenBudget() });

  it("skips a model the organization has blocked (403)", async () => {
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      const { model } = bodyOf(init);
      return model === "a"
        ? new Response('{"error":{"code":"model_permission_blocked_org","message":"blocked at the organization level"}}', { status: 403 })
        : ok(model);
    });
    expect((await p().chat({ agent: "coder", messages: [] })).model).toBe("b");
  });

  it("samples again after a malformed tool call", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async () =>
      ++calls === 1 ? new Response('{"error":{"code":"tool_use_failed","message":"Failed to parse tool call arguments as JSON"}}', { status: 400 }) : ok("a"),
    );
    expect((await p().chat({ agent: "reviewer", messages: [] })).model).toBe("a");
    expect(calls).toBe(2);
  });
});
