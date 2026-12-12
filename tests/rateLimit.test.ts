import { describe, expect, it } from "vitest";
import { RateLimiter, clientIp } from "@/lib/rateLimit";
import { withRetry, LLMError } from "@/lib/llm";

describe("RateLimiter", () => {
  it("allows up to the limit, then blocks until the window passes", () => {
    const rl = new RateLimiter(2, 1000);
    expect(rl.check("a", 0).ok).toBe(true);
    expect(rl.check("a", 10).ok).toBe(true);
    expect(rl.check("a", 20).ok).toBe(false);
    expect(rl.check("b", 20).ok).toBe(true);
    expect(rl.check("a", 1001).ok).toBe(true);
  });
  it("reads the first forwarded IP", () => {
    expect(clientIp(new Headers({ "x-forwarded-for": "1.2.3.4, 10.0.0.1" }))).toBe("1.2.3.4");
  });
});

describe("withRetry", () => {
  it("retries transient errors and gives up on permanent ones", async () => {
    let calls = 0;
    const value = await withRetry(async () => {
      calls++;
      if (calls < 3) throw new LLMError("busy", 503, true);
      return "ok";
    }, { baseDelayMs: 1 });
    expect(value).toBe("ok");

    let permanent = 0;
    await expect(withRetry(async () => { permanent++; throw new LLMError("bad key", 401, false); }, { baseDelayMs: 1 })).rejects.toThrow("bad key");
    expect(permanent).toBe(1);
  });
});
