"use client";

import { strToU8, zipSync } from "fflate";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentName, PipelineEvent, RunResult } from "@/lib/events";
import { buildPreviewHtml, PREVIEW_MESSAGE_SOURCE } from "@/lib/preview";
import type { CheckResult, GeneratedFile, Plan, Review } from "@/lib/schemas";

const MAX_IDEA = 280;

const EXAMPLES = [
  "A pomodoro timer with a task list and session history",
  "A tip calculator that splits the bill between friends",
  "A habit tracker with a 7-day streak grid",
  "A memory card matching game with a move counter",
  "A markdown note pad with live preview",
];

type Tab = "preview" | "code" | "spec" | "review";
type Status = "idle" | "running" | "done" | "error";

interface Props {
  hasKey: boolean;
  canDeploy: boolean;
  providerLabel: string | null;
  repoUrl: string;
}

const AGENT_LABEL: Record<AgentName, string> = {
  orchestrator: "Orchestrator",
  planner: "Planner",
  coder: "Coder",
  reviewer: "Reviewer",
};

export default function ShipIt({ hasKey, canDeploy, providerLabel, repoUrl }: Props) {
  const [idea, setIdea] = useState("");
  const [status, setStatus] = useState<Status>("idle");
  const [events, setEvents] = useState<PipelineEvent[]>([]);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [files, setFiles] = useState<GeneratedFile[]>([]);
  const [checks, setChecks] = useState<CheckResult[]>([]);
  const [review, setReview] = useState<Review | null>(null);
  const [result, setResult] = useState<RunResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("preview");
  const [activeFile, setActiveFile] = useState("index.html");
  const [runtimeErrors, setRuntimeErrors] = useState<string[]>([]);
  const [previewKey, setPreviewKey] = useState(0);
  const [deployState, setDeployState] = useState<{ status: "idle" | "busy" | "done" | "error"; message?: string }>({ status: "idle" });
  const abortRef = useRef<AbortController | null>(null);
  const logRef = useRef<HTMLOListElement | null>(null);

  const fileMap = useMemo(() => Object.fromEntries(files.map((f) => [f.path, f.content])), [files]);
  const previewHtml = useMemo(() => (files.length ? buildPreviewHtml(fileMap) : ""), [fileMap, files.length]);

  // Runtime errors reported by the sandboxed preview.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const data = e.data as { source?: string; kind?: string; message?: string };
      if (data?.source !== PREVIEW_MESSAGE_SOURCE || data.kind === "loaded") return;
      if (data.kind === "error" && data.message) {
        setRuntimeErrors((prev) => (prev.includes(data.message!) ? prev : [...prev, data.message!].slice(-10)));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    logRef.current?.lastElementChild?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [events.length]);

  const handleEvent = useCallback((event: PipelineEvent) => {
    setEvents((prev) => [...prev, event]);
    switch (event.type) {
      case "plan":
        setPlan(event.plan);
        break;
      case "files":
        setFiles(event.files);
        setRuntimeErrors([]);
        setPreviewKey((k) => k + 1);
        setTab((t) => (t === "spec" ? "preview" : t));
        break;
      case "checks":
        setChecks(event.results);
        break;
      case "review":
        setReview(event.review);
        break;
      case "done":
        setResult(event.result);
        setStatus("done");
        break;
      case "error":
        setError(event.message);
        setStatus("error");
        break;
    }
  }, []);

  const start = useCallback(
    async (body: Record<string, unknown>, keepState = false) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setStatus("running");
      setError(null);
      setDeployState({ status: "idle" });
      setEvents([]);
      setResult(null);
      setReview(null);
      setChecks([]);
      if (!keepState) {
        setPlan(null);
        setFiles([]);
        setTab("spec");
      }
      try {
        const res = await fetch("/api/run", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          const data = (await res.json().catch(() => ({}))) as { message?: string };
          throw new Error(data.message ?? `Request failed (${res.status})`);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let finished = false;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            const event = JSON.parse(line) as PipelineEvent;
            if (event.type === "done" || event.type === "error") finished = true;
            handleEvent(event);
          }
        }
        if (!finished) throw new Error("The connection closed before the agents finished. Try again.");
      } catch (err) {
        if ((err as Error).name === "AbortError") {
          setStatus("idle");
          return;
        }
        setError((err as Error).message);
        setStatus("error");
      }
    },
    [handleEvent],
  );

  const submit = (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = idea.trim();
    if (trimmed.length < 8 || status === "running" || !hasKey) return;
    void start({ idea: trimmed });
  };

  const repair = () => {
    if (!plan || !files.length || !runtimeErrors.length) return;
    void start({ idea: idea.trim() || plan.summary, repair: { plan, files, errors: runtimeErrors } }, true);
  };

  const download = () => {
    const zip = zipSync(Object.fromEntries(files.map((f) => [f.path, strToU8(f.content)])));
    const blob = new Blob([zip as BlobPart], { type: "application/zip" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${slugify(plan?.appName ?? "shipit-app")}.zip`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const openInTab = () => {
    const url = URL.createObjectURL(new Blob([buildPreviewHtml(fileMap, { reporter: false })], { type: "text/html" }));
    window.open(url, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  const deploy = async () => {
    setDeployState({ status: "busy" });
    try {
      const res = await fetch("/api/deploy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ appName: plan?.appName ?? "app", files }),
      });
      const data = (await res.json()) as { url?: string; message?: string };
      if (!res.ok || !data.url) throw new Error(data.message ?? "Deploy failed");
      setDeployState({ status: "done", message: data.url });
    } catch (err) {
      setDeployState({ status: "error", message: (err as Error).message });
    }
  };

  const stages = useMemo(() => stageState(events, status), [events, status]);
  const totalTokens = result
    ? Object.values(result.usage).reduce((s, u) => s + u.promptTokens + u.completionTokens, 0)
    : 0;
  const started = status !== "idle" || events.length > 0;

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="logo" aria-hidden>
            ⛵
          </span>
          <span>ShipIt</span>
          <span className="tag">multi-agent AI engineer</span>
        </div>
        <nav className="topnav">
          {providerLabel && <span className="pill subtle">{providerLabel}</span>}
          <a href={repoUrl} target="_blank" rel="noreferrer" className="pill">
            GitHub
          </a>
        </nav>
      </header>

      {!hasKey && (
        <div className="banner" role="status">
          <strong>Almost ready.</strong> This deployment has no LLM key yet. Add <code>GROQ_API_KEY</code> in the Vercel
          project under Settings → Environment Variables, then redeploy. You can get a free key at{" "}
          <a href="https://console.groq.com/keys" target="_blank" rel="noreferrer">
            console.groq.com/keys
          </a>
          .
        </div>
      )}

      <section className={`hero ${started ? "compact" : ""}`}>
        {!started && (
          <>
            <h1>
              One line in. <span className="grad">A working app out.</span>
            </h1>
            <p className="lede">
              A <b>Planner</b> writes the spec, a <b>Coder</b> builds it, a <b>Reviewer</b> inspects it with tools and
              sends it back until it passes. Watch every step live.
            </p>
          </>
        )}
        <form className="prompt" onSubmit={submit}>
          <textarea
            value={idea}
            onChange={(e) => setIdea(e.target.value.slice(0, MAX_IDEA))}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            placeholder="Describe a small web app, e.g. a budget tracker with categories and a monthly chart"
            rows={2}
            maxLength={MAX_IDEA}
            disabled={!hasKey}
            aria-label="App idea"
          />
          <div className="prompt-row">
            <span className="count">
              {idea.length}/{MAX_IDEA}
            </span>
            {status === "running" ? (
              <button type="button" className="btn ghost" onClick={() => abortRef.current?.abort()}>
                Stop
              </button>
            ) : null}
            <button className="btn primary" disabled={!hasKey || status === "running" || idea.trim().length < 8}>
              {status === "running" ? "Shipping…" : "Ship it →"}
            </button>
          </div>
        </form>
        {!started && (
          <div className="examples">
            {EXAMPLES.map((ex) => (
              <button key={ex} type="button" className="chip" onClick={() => setIdea(ex)} disabled={!hasKey}>
                {ex}
              </button>
            ))}
          </div>
        )}
      </section>

      {started && (
        <main className="workspace">
          <aside className="panel activity">
            <div className="stages">
              {stages.map((s) => (
                <div key={s.label} className={`stage ${s.state}`}>
                  <span className="dot" />
                  {s.label}
                </div>
              ))}
            </div>
            <ol className="log" ref={logRef}>
              {events.map((e, i) => (
                <EventRow key={i} event={e} />
              ))}
              {status === "running" && (
                <li className="row working">
                  <span className="spinner" /> working…
                </li>
              )}
            </ol>
            {result && (
              <div className={`summary ${result.passed ? "ok" : "warn"}`}>
                <div className="summary-title">{result.passed ? "✓ Shipped" : "⚠ Shipped with open issues"}</div>
                <div className="stats">
                  <Stat label="attempts" value={String(result.attempts)} />
                  <Stat label="time" value={`${(result.durationMs / 1000).toFixed(1)}s`} />
                  <Stat label="tokens" value={totalTokens.toLocaleString()} />
                  <Stat label="checks" value={`${checks.filter((c) => c.passed).length}/${checks.length}`} />
                </div>
              </div>
            )}
            {error && <div className="error">{error}</div>}
          </aside>

          <section className="panel output">
            <div className="tabs" role="tablist">
              {(["preview", "code", "spec", "review"] as Tab[]).map((t) => (
                <button key={t} role="tab" aria-selected={tab === t} className={`tab ${tab === t ? "active" : ""}`} onClick={() => setTab(t)}>
                  {t[0].toUpperCase() + t.slice(1)}
                  {t === "review" && review && <span className={`badge ${review.passed ? "ok" : "warn"}`}>{review.passed ? "pass" : "fail"}</span>}
                  {t === "preview" && runtimeErrors.length > 0 && <span className="badge warn">{runtimeErrors.length}</span>}
                </button>
              ))}
              <div className="tab-actions">
                {files.length > 0 && (
                  <>
                    <button className="btn small ghost" onClick={openInTab}>
                      Open ↗
                    </button>
                    <button className="btn small ghost" onClick={download}>
                      Download .zip
                    </button>
                    {canDeploy && status === "done" && (
                      <button className="btn small" onClick={deploy} disabled={deployState.status === "busy"}>
                        {deployState.status === "busy" ? "Deploying…" : "Deploy to Vercel"}
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>

            {deployState.status === "done" && (
              <div className="notice ok">
                Deployed:{" "}
                <a href={deployState.message} target="_blank" rel="noreferrer">
                  {deployState.message}
                </a>
              </div>
            )}
            {deployState.status === "error" && <div className="notice warn">Deploy failed: {deployState.message}</div>}

            <div className="tab-body">
              {tab === "preview" &&
                (files.length ? (
                  <div className="preview-wrap">
                    {runtimeErrors.length > 0 && (
                      <div className="notice warn runtime">
                        <div>
                          <b>Runtime errors in the preview:</b>
                          <ul>
                            {runtimeErrors.map((m) => (
                              <li key={m}>{m}</li>
                            ))}
                          </ul>
                        </div>
                        {status !== "running" && (
                          <button className="btn small" onClick={repair}>
                            Send to the Coder to fix
                          </button>
                        )}
                      </div>
                    )}
                    <iframe
                      key={previewKey}
                      title="Generated app preview"
                      className="preview"
                      sandbox="allow-scripts allow-forms allow-modals"
                      srcDoc={previewHtml}
                    />
                  </div>
                ) : (
                  <Empty text="The preview appears as soon as the Coder writes the first version." />
                ))}

              {tab === "code" &&
                (files.length ? (
                  <div className="code-view">
                    <div className="file-tabs">
                      {files.map((f) => (
                        <button key={f.path} className={`file-tab ${activeFile === f.path ? "active" : ""}`} onClick={() => setActiveFile(f.path)}>
                          {f.path}
                        </button>
                      ))}
                    </div>
                    <pre className="code">
                      <code>{fileMap[activeFile] ?? ""}</code>
                    </pre>
                  </div>
                ) : (
                  <Empty text="No code yet." />
                ))}

              {tab === "spec" &&
                (plan ? (
                  <div className="spec">
                    <h2>{plan.appName}</h2>
                    <p>{plan.summary}</p>
                    <h3>Features</h3>
                    <ul>
                      {plan.features.map((f) => (
                        <li key={f}>{f}</li>
                      ))}
                    </ul>
                    <h3>UI contract</h3>
                    <table>
                      <tbody>
                        {plan.uiElements.map((el) => (
                          <tr key={el.id}>
                            <td>
                              <code>#{el.id}</code>
                            </td>
                            <td>
                              <code>&lt;{el.element}&gt;</code>
                            </td>
                            <td>{el.purpose}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <h3>Acceptance criteria</h3>
                    <ul>
                      {plan.acceptanceCriteria.map((c) => (
                        <li key={c}>{c}</li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <Empty text={status === "running" ? "The Planner is writing the spec…" : "No spec yet."} />
                ))}

              {tab === "review" && (
                <div className="review">
                  <h3>Static checks</h3>
                  {checks.length ? (
                    <ul className="checks">
                      {checks.map((c) => (
                        <li key={c.name} className={c.passed ? "pass" : c.severity === "blocker" ? "fail" : "soft"}>
                          <span className="mark">{c.passed ? "✓" : c.severity === "blocker" ? "✗" : "!"}</span>
                          <b>{c.name}</b> {c.details}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="muted">Not run yet.</p>
                  )}
                  <h3>Reviewer verdict</h3>
                  {review ? (
                    <>
                      <ul className="checks">
                        {review.criteria.map((c) => (
                          <li key={c.criterion} className={c.met ? "pass" : "fail"}>
                            <span className="mark">{c.met ? "✓" : "✗"}</span>
                            <b>{c.criterion}</b> <span className="muted">{c.evidence}</span>
                          </li>
                        ))}
                      </ul>
                      {review.issues.length > 0 && (
                        <>
                          <h3>Issues</h3>
                          <ul className="checks">
                            {review.issues.map((i, n) => (
                              <li key={n} className={i.severity === "blocker" ? "fail" : "soft"}>
                                <span className="mark">{i.severity === "blocker" ? "✗" : "!"}</span>
                                <b>{i.file}</b> {i.description}
                              </li>
                            ))}
                          </ul>
                        </>
                      )}
                    </>
                  ) : (
                    <p className="muted">Waiting for the Reviewer.</p>
                  )}
                </div>
              )}
            </div>
          </section>
        </main>
      )}

      <footer className="footer">
        Built with Next.js and Groq. Generated code runs only inside a sandboxed iframe in your browser.{" "}
        <a href={repoUrl} target="_blank" rel="noreferrer">
          Source and evals
        </a>
      </footer>
    </div>
  );
}

function EventRow({ event }: { event: PipelineEvent }) {
  const time = new Date(event.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const agent = "agent" in event ? event.agent : "orchestrator";
  let body: React.ReactNode = null;
  switch (event.type) {
    case "run_start":
      body = <>Run started on {event.provider} · {event.model}</>;
      break;
    case "agent_start":
      body = (
        <>
          <b>{event.message}</b>
          {event.attempt > 1 && <span className="muted"> · attempt {event.attempt}</span>}
        </>
      );
      break;
    case "agent_end":
      body = (
        <>
          {event.message} <span className="muted">· {(event.durationMs / 1000).toFixed(1)}s</span>
        </>
      );
      break;
    case "log":
      body = event.message;
      break;
    case "retry":
      body = <span className="retry">↻ {event.reason}</span>;
      break;
    case "tool_call":
      body = (
        <>
          <code className="tool">
            {event.name}({event.args})
          </code>{" "}
          <span className="muted">→ {event.result}</span>
        </>
      );
      break;
    case "checks": {
      const failed = event.results.filter((r) => !r.passed && r.severity === "blocker");
      body = failed.length ? (
        <span className="retry">Static checks: {failed.map((f) => f.name).join(", ")} failed</span>
      ) : (
        <>Static checks: all {event.results.filter((r) => r.severity === "blocker").length} blocking checks passed</>
      );
      break;
    }
    case "error":
      body = <span className="err">{event.message}</span>;
      break;
    default:
      return null;
  }
  return (
    <li className={`row ${agent}`}>
      <span className="time">{time}</span>
      <span className={`who ${agent}`}>{AGENT_LABEL[agent as AgentName] ?? agent}</span>
      <span className="what">{body}</span>
    </li>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <div className="stat-value">{value}</div>
      <div className="stat-label">{label}</div>
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <div className="empty">{text}</div>;
}

function stageState(events: PipelineEvent[], status: Status) {
  const started = (a: AgentName) => events.some((e) => e.type === "agent_start" && e.agent === a);
  const ended = (a: AgentName) => {
    const starts = events.filter((e) => e.type === "agent_start" && e.agent === a).length;
    const ends = events.filter((e) => e.type === "agent_end" && e.agent === a).length;
    return starts > 0 && starts === ends;
  };
  const attempts = events.filter((e) => e.type === "agent_start" && e.agent === "coder").length;
  const done = events.find((e) => e.type === "done");
  const state = (a: AgentName) => (ended(a) ? "done" : started(a) ? (status === "running" ? "active" : "stopped") : "todo");
  return [
    { label: "Plan", state: state("planner") },
    { label: attempts > 1 ? `Code ×${attempts}` : "Code", state: state("coder") },
    { label: "Review", state: state("reviewer") },
    { label: "Ship", state: done ? (done.type === "done" && done.result.passed ? "done" : "warn") : "todo" },
  ];
}

function slugify(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "app";
}
