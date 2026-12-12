import ShipIt from "@/components/ShipIt";
import { DEFAULT_GROQ_MODEL, hasProviderKey } from "@/lib/llm";

export const dynamic = "force-dynamic";

export default function Page() {
  const providerLabel = process.env.SHIPIT_MOCK === "1"
    ? "mock (offline demo)"
    : process.env.GROQ_API_KEY
      ? `Groq · ${process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL}`
      : process.env.OPENROUTER_API_KEY
        ? `OpenRouter · ${process.env.OPENROUTER_MODEL || DEFAULT_GROQ_MODEL}`
        : null;

  return (
    <ShipIt
      hasKey={hasProviderKey()}
      canDeploy={Boolean(process.env.VERCEL_TOKEN)}
      providerLabel={providerLabel}
      repoUrl={process.env.NEXT_PUBLIC_REPO_URL || "https://github.com/Chanukya07/shipit"}
    />
  );
}
