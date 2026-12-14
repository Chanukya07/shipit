# ⛵ ShipIt

**A multi-agent AI software engineer.** Type a one-line app idea. A Planner agent writes a spec, a Coder agent builds it, a tool-using Reviewer agent inspects it, and the loop self-corrects until the app passes. You watch every step stream live, then run the result in a sandboxed preview, download it, or deploy it.

**Live demo:** https://shipit-phi.vercel.app

![Next.js](https://img.shields.io/badge/Next.js-16-black) ![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6) ![Groq](https://img.shields.io/badge/LLM-Groq-f55036) ![Tests](https://img.shields.io/badge/tests-vitest-6e9f18)

---

## What it shows

| Skill | Where it lives |
| --- | --- |
| **Agent orchestration** | Planner → Coder → Reviewer loop with a bounded self-correction cycle ([`orchestrator.ts`](src/lib/orchestrator.ts)) |
| **Tool use** | The Reviewer calls `run_static_checks`, `read_file`, `search_code`, `list_files` and must finish with `submit_review` ([`reviewer.ts`](src/lib/agents/reviewer.ts)) |
| **Structured outputs** | Strict JSON-Schema outputs for the plan and fix edits, re-validated with Zod, with one repair try ([`base.ts`](src/lib/agents/base.ts)). Whole files come back as plain-text blocks, which avoids JSON-escaping failures on large HTML and JS ([`coder.ts`](src/lib/agents/coder.ts)) |
| **Grounding LLM judgment in facts** | Deterministic static checks (JS parsed with Acorn, DOM-id contract, linked assets) always override an optimistic LLM verdict ([`checks.ts`](src/lib/checks.ts)) |
| **Reliability** | Rate-limit-aware model rotation (a 429 on one model switches to the next at once), backoff that honours `Retry-After` and Groq's token-reset headers, provider fallback (Groq → OpenRouter), per-step limits, cancellation |
| **Streaming UX** | NDJSON event stream from a Node route handler, rendered as a live agent timeline |
| **Evals** | A benchmark harness with pass rates, first-try rate, runtime smoke tests in jsdom, latency and token cost ([`evals/`](evals)) |
| **Safety** | Generated code only runs in a sandboxed iframe in the visitor's browser, never on the server. Per-IP rate limit and prompt length cap on the public demo |

## Architecture

```mermaid
flowchart LR
    U([User idea]) --> API["/api/run<br/>(rate limit, validation)"]
    API --> O{{Orchestrator}}
    O --> P[Planner agent<br/>structured spec + UI contract]
    P --> C[Coder agent<br/>index.html · style.css · app.js]
    C --> S[Static checks<br/>Acorn parse · DOM ids · links]
    S --> R[Reviewer agent<br/>tool-calling loop]
    R -- tools --> T[(read_file · search_code ·<br/>run_static_checks · list_files)]
    R -->|blockers| C
    R -->|approved| D([Result])
    O -. NDJSON event stream .-> UI[Live timeline]
    D --> V[Sandboxed iframe preview]
    V -. runtime errors .-> C
    D --> Z[Download .zip / optional Vercel deploy]
```

### The agents

| Agent | Input | Output | How it's constrained |
| --- | --- | --- | --- |
| **Planner** | One-line idea | App name, features, a **UI contract** (every interactive element with a fixed DOM id), acceptance criteria | Strict JSON Schema + Zod |
| **Coder** | Spec (and, on retries, current files + concrete issues) | Exactly `index.html`, `style.css`, `app.js` | Strict JSON Schema; file names are an enum; size caps |
| **Reviewer** | Spec + files, through tools only | Pass/fail, per-criterion evidence, issues tagged `blocker` or `minor` | Up to 8 tool steps; must call `submit_review`; blocking static-check failures override its verdict |

The **UI contract** is the key idea: the Planner commits to element ids, and the checks can then verify the Coder honoured them without running any code. It turns a fuzzy "does it work?" into facts the Reviewer can cite.

### The self-correction loop

1. Coder writes the files.
2. Static checks run (no code execution).
3. Reviewer inspects with tools and submits a verdict.
4. If there are blockers, only the blockers go back to the Coder, which answers with search/replace edits to the current files (whitespace-tolerant matching, one retry for edits that miss). Up to 3 attempts.
5. In the browser, the preview reports uncaught runtime errors. One click sends them back to the Coder for a repair pass.

## Eval results

The harness runs every benchmark in [`evals/benchmarks.json`](evals/benchmarks.json) through the full pipeline, then loads each generated app in jsdom and clicks every button.

<!-- EVAL:START -->
Last run: 2026-12-14 · groq · `openai/gpt-oss-120b` · 8 benchmarks

| Metric | Result |
| --- | --- |
| Shipped (reviewer approved, no blocking check) | 100% |
| Approved on first attempt | 100% |
| Fixed by the self-correction loop | 0 of 8 |
| Runtime smoke test passed (jsdom, every button clicked) | 100% |
| UI contract met (all planned ids rendered) | 100% |
| Avg coder attempts | 1.00 |
| Avg time per app | 22.3s |
| Avg tokens per app | 6,154 |

<details><summary>Per-benchmark results</summary>

| Benchmark | Shipped | Attempts | Runtime | Time |
| --- | --- | --- | --- | --- |
| todo | ✅ | 1 | ✅ | 5.2s |
| tip | ✅ | 1 | ✅ | 20.8s |
| pomodoro | ✅ | 1 | ✅ | 34.2s |
| units | ✅ | 1 | ✅ | 8.7s |
| quiz | ✅ | 1 | ✅ | 46.3s |
| tictactoe | ✅ | 1 | ✅ | 7.9s |
| habits | ✅ | 1 | ✅ | 38.8s |
| notes | ✅ | 1 | ✅ | 16.5s |

</details>
<!-- EVAL:END -->

Metrics: **shipped** (reviewer approved and no blocking check failed), **first-try** (approved without self-correction), **runtime ok** (loads and survives a click on every button with no uncaught error), **UI contract** (every planned id is in the rendered DOM), plus attempts, latency and tokens per app.

## Run it locally

```bash
git clone https://github.com/Chanukya07/shipit && cd shipit
npm install
cp .env.example .env.local      # add GROQ_API_KEY (free at console.groq.com/keys)
npm run dev                     # http://localhost:3000
```

No key yet? `SHIPIT_MOCK=1 npm run dev` runs the whole pipeline offline with a scripted mock LLM. Its first draft has a deliberate bug, so you can watch the Reviewer catch it and the Coder fix it.

```bash
npm test          # unit + pipeline tests (mock LLM, no key needed)
npm run eval      # benchmark the real model; updates the table above
npm run eval -- --mock   # check the harness itself offline
```

### Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `GROQ_API_KEY` | yes | LLM provider (Groq, OpenAI-compatible API) |
| `GROQ_MODEL` | no | Coder model. Defaults to `openai/gpt-oss-120b` |
| `GROQ_FAST_MODEL` | no | Planner and reviewer model. Defaults to `openai/gpt-oss-20b` |
| `GROQ_FALLBACK_MODELS` | no | Comma-separated models to switch to on a rate limit. Defaults to `openai/gpt-oss-20b,qwen/qwen3.8-27b` |
| `GROQ_REASONING_EFFORT` | no | `low` (default), `medium` or `high` for gpt-oss models |
| `GROQ_TPM_LIMIT` | no | Tokens per minute per model (default `8000`, Groq's free tier). Raise it on a paid tier |
| `OPENROUTER_API_KEY` / `OPENROUTER_MODEL` | no | Fallback provider if Groq is missing or keeps failing |
| `VERCEL_TOKEN` / `VERCEL_TEAM_ID` | no | Shows a "Deploy to Vercel" button for generated apps |
| `SHIPIT_MOCK` | no | `1` = offline scripted LLM for development |

Without any key the site still deploys and shows a friendly "add `GROQ_API_KEY`" message.

## Deploy your own

1. Import the repo into Vercel (framework: Next.js, no settings to change).
2. Add `GROQ_API_KEY` under **Settings → Environment Variables**.
3. Redeploy.

## Design decisions

- **Vanilla three-file output.** Small apps, no build step, instant preview. It keeps the agents' job well defined and the eval measurable.
- **No server-side execution of generated code.** The public server only parses code (Acorn). Execution happens in a sandboxed iframe (`allow-scripts`, no same-origin) or, for evals, in jsdom on your own machine.
- **LLM verdicts are checked, not trusted.** A failing blocker check always overrides the Reviewer.
- **Fetch, not SDKs.** Groq and OpenRouter share the OpenAI wire format, so one 150-line client handles both, with retries and fallback.
- **Built for free-tier limits.** Groq's free tier allows 8K tokens per minute per model, and Groq rejects any request whose prompt plus `max_completion_tokens` is bigger than that. So the client estimates each prompt, caps the completion to fit, and paces calls from Groq's `x-ratelimit-remaining-tokens` header: it uses whichever model has tokens now and waits for the refill only when none does ([`llm.ts`](src/lib/llm.ts)). The reviewer gets the static check results and the code up front, so most reviews take one call. Fix rounds send search/replace edits instead of three whole files. If tokens still run out, the reviewer falls back to the static checks and a fix round is skipped, so a run ends with the best version instead of an error.
- **In-memory rate limiting.** Per serverless instance, zero infrastructure. Swap in Redis/Upstash for strict global limits.

## Project layout

```
src/
  app/                 Next.js App Router (page + /api/run, /api/deploy)
  components/ShipIt.tsx  Client UI: prompt, live timeline, preview/code/spec/review tabs
  lib/
    orchestrator.ts    The agent loop
    agents/            planner.ts · coder.ts · reviewer.ts · base.ts (model calls, structured output)
    checks.ts          Deterministic static checks
    llm.ts             OpenAI-compatible client, retries, provider fallback
    preview.ts         Inlines the 3 files into one sandbox-ready document
    mock.ts            Scripted LLM for tests and offline demos
    rateLimit.ts       Sliding-window limiter
evals/                 Benchmarks, harness, jsdom runtime smoke test
tests/                 Vitest suites
```

## License

MIT
