import { z } from "zod";
import { CodeSchema } from "@/lib/schemas";
import { clientIp, deployLimiter } from "@/lib/rateLimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Optional: deploys a generated app as a static site on Vercel.
 * Only active when VERCEL_TOKEN is set; the UI hides the button otherwise.
 */

const BodySchema = z.object({
  appName: z.string().max(60),
  files: CodeSchema.shape.files,
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export async function POST(req: Request) {
  const token = process.env.VERCEL_TOKEN;
  if (!token) return json(404, { error: "disabled", message: "Deploying is not enabled on this instance." });

  if (!deployLimiter.check(clientIp(req.headers)).ok) {
    return json(429, { error: "rate_limited", message: "Deploy limit reached. Try again later." });
  }

  let body: z.infer<typeof BodySchema>;
  try {
    body = BodySchema.parse(await req.json());
  } catch {
    return json(400, { error: "bad_request", message: "Invalid files." });
  }

  const slug =
    body.appName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "app";
  const team = process.env.VERCEL_TEAM_ID ? `?teamId=${encodeURIComponent(process.env.VERCEL_TEAM_ID)}` : "";

  const res = await fetch(`https://api.vercel.com/v13/deployments${team}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      name: `shipit-${slug}`,
      target: "production",
      files: body.files.map((f) => ({ file: f.path, data: f.content })),
      projectSettings: { framework: null, buildCommand: null, outputDirectory: null, installCommand: null },
    }),
  });
  const data = (await res.json().catch(() => ({}))) as { url?: string; error?: { message?: string } };
  if (!res.ok || !data.url) {
    return json(502, { error: "deploy_failed", message: data.error?.message ?? `Vercel returned ${res.status}` });
  }
  return json(200, { url: `https://${data.url}` });
}
