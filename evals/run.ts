/**
 * ShipIt eval harness.
 *
 *   npm run eval                 # all benchmarks with the provider from env (.env.local is loaded)
 *   npm run eval -- --limit 3    # first 3 benchmarks
 *   npm run eval -- --mock       # offline, scripted mock LLM (checks the harness itself)
 *
 * For each benchmark idea it runs the full pipeline and measures:
 *   - shipped:      pipeline finished with reviewer approval and no blocking static check
 *   - first try:    approved on the first coder attempt (no self-correction needed)
 *   - runtime ok:   the app loads in jsdom and survives clicking every button with no uncaught error
 *   - contract:     every UI id from the plan exists in the rendered DOM
 *   - attempts, latency, tokens
 * Results go to evals/results/latest.json and a table is written into README.md.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createProviderFromEnv } from "../src/lib/llm";
import { runPipeline } from "../src/lib/orchestrator";
import { toFileMap } from "../src/lib/checks";
import { runtimeSmokeTest } from "./lib/runtime";

interface Benchmark { id: string; idea: string }
interface Row {
  id: string;
  idea: string;
  shipped: boolean;
  firstTry: boolean;
  runtimeOk: boolean;
  contractOk: boolean;
  attempts: number;
  seconds: number;
  tokens: number;
  error?: string;
  runtimeErrors?: string[];
}

const root = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const mock = args.includes("--mock");
const limitIdx = args.indexOf("--limit");
const limit = limitIdx >= 0 ? Number(args[limitIdx + 1]) : Infinity;

function loadDotEnv() {
  for (const file of [".env.local", ".env"]) {
    const p = path.join(root, file);
    if (!existsSync(p)) continue;
    for (const line of readFileSync(p, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]] && m[2]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}

const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : "n/a");

async function main() {
  loadDotEnv();
  if (mock) process.env.SHIPIT_MOCK = "1";
  const benchmarks = (JSON.parse(readFileSync(path.join(__dirname, "benchmarks.json"), "utf8")) as Benchmark[]).slice(0, limit);

  // A fresh provider per benchmark keeps the mock's scripted state independent.
  const probe = await createProviderFromEnv();
  if (!probe) {
    console.error("No provider configured. Set GROQ_API_KEY (or OPENROUTER_API_KEY), or pass --mock.");
    process.exit(1);
  }
  console.log(`Running ${benchmarks.length} benchmark(s) on ${probe.name} · ${probe.model}\n`);

  const rows: Row[] = [];
  for (const b of benchmarks) {
    const provider = (await createProviderFromEnv())!;
    const t0 = Date.now();
    process.stdout.write(`• ${b.id.padEnd(10)} `);
    try {
      const result = await runPipeline({ idea: b.idea, provider, emit: () => {} });
      const runtime = await runtimeSmokeTest(toFileMap(result.files), result.plan);
      const tokens = Object.values(result.usage).reduce((s, u) => s + u.promptTokens + u.completionTokens, 0);
      const row: Row = {
        id: b.id,
        idea: b.idea,
        shipped: result.passed,
        firstTry: result.passed && result.attempts === 1,
        runtimeOk: runtime.ok,
        contractOk: runtime.missingPlannedIds.length === 0,
        attempts: result.attempts,
        seconds: (Date.now() - t0) / 1000,
        tokens,
        runtimeErrors: runtime.errors,
      };
      rows.push(row);
      console.log(`${row.shipped ? "shipped" : "open issues"} · attempts ${row.attempts} · runtime ${row.runtimeOk ? "ok" : "errors"} · ${row.seconds.toFixed(1)}s`);
      if (!runtime.ok) console.log(`    runtime errors: ${runtime.errors.join(" | ")}`);
      if (runtime.missingPlannedIds.length) console.log(`    planned ids missing from the DOM: ${runtime.missingPlannedIds.join(", ")}`);
      if (process.env.EVAL_DUMP && (!runtime.ok || runtime.missingPlannedIds.length)) {
        for (const f of result.files.filter((f) => f.path !== "style.css")) {
          console.log(`    --- ${f.path} ---\n${f.content.split("\n").map((l, i) => `    ${i + 1}: ${l}`).join("\n")}`);
        }
      }
    } catch (err) {
      rows.push({ id: b.id, idea: b.idea, shipped: false, firstTry: false, runtimeOk: false, contractOk: false, attempts: 0, seconds: (Date.now() - t0) / 1000, tokens: 0, error: (err as Error).message });
      console.log(`error: ${(err as Error).message.slice(0, 120)}`);
    }
  }

  const n = rows.length;
  const count = (f: (r: Row) => boolean) => rows.filter(f).length;
  const avg = (f: (r: Row) => number) => (n ? rows.reduce((s, r) => s + f(r), 0) / n : 0);
  const summary = {
    date: new Date().toISOString().slice(0, 10),
    provider: probe.name,
    model: probe.model,
    benchmarks: n,
    shippedRate: pct(count((r) => r.shipped), n),
    firstTryRate: pct(count((r) => r.firstTry), n),
    selfCorrected: count((r) => r.shipped && r.attempts > 1),
    runtimeOkRate: pct(count((r) => r.runtimeOk), n),
    contractRate: pct(count((r) => r.contractOk), n),
    avgAttempts: avg((r) => r.attempts).toFixed(2),
    avgSeconds: avg((r) => r.seconds).toFixed(1),
    avgTokens: Math.round(avg((r) => r.tokens)),
  };

  const outDir = path.join(__dirname, "results");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, mock ? "mock.json" : "latest.json"), JSON.stringify({ summary, rows }, null, 2));

  const table = [
    `Last run: ${summary.date} · ${summary.provider} · \`${summary.model}\` · ${n} benchmarks${mock ? " · **mock LLM (harness self-test, not a model score)**" : ""}`,
    "",
    "| Metric | Result |",
    "| --- | --- |",
    `| Shipped (reviewer approved, no blocking check) | ${summary.shippedRate} |`,
    `| Approved on first attempt | ${summary.firstTryRate} |`,
    `| Fixed by the self-correction loop | ${summary.selfCorrected} of ${n} |`,
    `| Runtime smoke test passed (jsdom, every button clicked) | ${summary.runtimeOkRate} |`,
    `| UI contract met (all planned ids rendered) | ${summary.contractRate} |`,
    `| Avg coder attempts | ${summary.avgAttempts} |`,
    `| Avg time per app | ${summary.avgSeconds}s |`,
    `| Avg tokens per app | ${summary.avgTokens.toLocaleString()} |`,
    "",
    "<details><summary>Per-benchmark results</summary>",
    "",
    "| Benchmark | Shipped | Attempts | Runtime | Time |",
    "| --- | --- | --- | --- | --- |",
    ...rows.map((r) => `| ${r.id} | ${r.shipped ? "✅" : "❌"} | ${r.attempts} | ${r.runtimeOk ? "✅" : "❌"} | ${r.seconds.toFixed(1)}s |`),
    "",
    "</details>",
  ].join("\n");

  console.log(`\n${table}\n`);

  if (!mock) {
    const readmePath = path.join(root, "README.md");
    const readme = readFileSync(readmePath, "utf8");
    const updated = readme.replace(/<!-- EVAL:START -->[\s\S]*<!-- EVAL:END -->/, `<!-- EVAL:START -->\n${table}\n<!-- EVAL:END -->`);
    writeFileSync(readmePath, updated);
    console.log("README.md eval section updated.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
