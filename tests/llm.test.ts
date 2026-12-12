import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAICompatibleProvider, parseDurationMs } from "@/lib/llm";

const ok = (model: string) =>
  new Response(JSON.stringify({ choices: [{ message: { content: `from ${model}` } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 });
const limited = () => new Response('{"error":{"message":"Rate limit reached"}}', { status: 429, headers: { "retry-after": "0.01" } });

afterEach(() => vi.unstubAllGlobals());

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
  const provider = () =>
    new OpenAICompatibleProvider({ name: "groq", baseUrl: "https://x", apiKey: "k", models: ["big", "small", "other"], fastModel: "small" });

  it("switches to the next model on a 429 without waiting", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const model = JSON.parse(String(init.body)).model as string;
      seen.push(model);
      return model === "big" ? limited() : ok(model);
    });
    const switches: string[] = [];
    const res = await provider().chat({ agent: "coder", messages: [], onModelSwitch: (s) => switches.push(`${s.from}->${s.to}`) });
    expect(res.content).toBe("from small");
    expect(seen).toEqual(["big", "small"]);
    expect(switches).toEqual(["big->small"]);
  });

  it("starts fast agents on the fast model", async () => {
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => ok(JSON.parse(String(init.body)).model));
    expect((await provider().chat({ agent: "reviewer", messages: [], fast: true })).model).toBe("small");
  });

  it("waits and retries when every model is limited", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      calls++;
      return calls <= 3 ? limited() : ok(JSON.parse(String(init.body)).model);
    });
    const retries: number[] = [];
    const res = await provider().chat({ agent: "coder", messages: [], onRetry: (r) => retries.push(r.attempt) });
    expect(res.model).toBe("big");
    expect(retries).toEqual([1]);
  });
});
