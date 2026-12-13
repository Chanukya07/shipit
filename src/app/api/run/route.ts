import { z } from "zod";
import { createProviderFromEnv } from "@/lib/llm";
import { runPipeline } from "@/lib/orchestrator";
import type { PipelineEvent } from "@/lib/events";
import { CodeSchema, PlanSchema } from "@/lib/schemas";
import { clientIp, MAX_IDEA_LENGTH, MIN_IDEA_LENGTH, runLimiter } from "@/lib/rateLimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const BodySchema = z.object({
  idea: z.string().trim().min(MIN_IDEA_LENGTH, "Describe the app in a few more words.").max(MAX_IDEA_LENGTH, `Keep the idea under ${MAX_IDEA_LENGTH} characters.`),
  repair: z
    .object({
      plan: PlanSchema,
      files: CodeSchema.shape.files,
      errors: z.array(z.string().max(500)).min(1).max(10),
    })
    .optional(),
});

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

export async function POST(req: Request) {
  const provider = await createProviderFromEnv();
  if (!provider) {
    return json(503, {
      error: "missing_key",
      message: "ShipIt needs an LLM key. Add GROQ_API_KEY in the Vercel project's Environment Variables, then redeploy.",
    });
  }

  let body: z.infer<typeof BodySchema>;
  try {
    body = BodySchema.parse(await req.json());
  } catch (err) {
    const message = err instanceof z.ZodError ? err.issues[0]?.message : "Invalid request body.";
    return json(400, { error: "bad_request", message });
  }

  const limit = runLimiter.check(clientIp(req.headers));
  if (!limit.ok) {
    const minutes = Math.ceil(limit.retryAfterMs / 60_000);
    return json(
      429,
      { error: "rate_limited", message: `You've hit the demo limit. Try again in about ${minutes} minute${minutes === 1 ? "" : "s"}.` },
      { "retry-after": String(Math.ceil(limit.retryAfterMs / 1000)) },
    );
  }

  const started = Date.now();
  const encoder = new TextEncoder();
  const abort = new AbortController();
  req.signal.addEventListener("abort", () => abort.abort());

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: PipelineEvent) => {
        try {
          controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
        } catch {
          // client went away
        }
      };
      try {
        await runPipeline({
          idea: body.idea,
          // Leave headroom under maxDuration so the stream ends cleanly.
          deadline: started + (maxDuration - 25) * 1000,
          provider,
          emit: send,
          signal: abort.signal,
          repair: body.repair && {
            plan: body.repair.plan,
            files: body.repair.files,
            issues: body.repair.errors.map((e) => ({ severity: "blocker" as const, file: "runtime", description: `Runtime error in the browser preview: ${e}` })),
          },
        });
      } catch (err) {
        console.error("[run] failed:", (err as Error).message);
        send({ type: "error", message: friendlyError(err as Error), at: Date.now() });
      } finally {
        controller.close();
      }
    },
    cancel() {
      abort.abort();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
      "x-ratelimit-remaining": String(limit.remaining),
    },
  });
}

function friendlyError(err: Error): string {
  const msg = err.message || "Unknown error";
  if (/\b401\b|invalid api key|invalid_api_key/i.test(msg)) return "The LLM provider rejected the API key. Check GROQ_API_KEY in Vercel.";
  if (/daily token limit|per day/i.test(msg)) {
    return "This demo has used today's free Groq tokens on every model. They refill over the day; try again later.";
  }
  if (/\b(429|413)\b|rate limit/i.test(msg)) {
    return "Groq's free tier allows 8,000 tokens per minute per model and this run couldn't get enough in time. Wait a minute and try again.";
  }
  return msg.slice(0, 300);
}

/** Temporary: lets a GET-only fetch tool run one end-to-end check. Removed after the test. */
export async function GET(req: Request) {
  const idea = new URL(req.url).searchParams.get("selftest");
  if (!idea) return json(404, { error: "not_found" });
  return POST(new Request(req.url, { method: "POST", headers: req.headers, body: JSON.stringify({ idea }), signal: req.signal }));
}
