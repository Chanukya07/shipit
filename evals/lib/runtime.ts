import { JSDOM, VirtualConsole } from "jsdom";
import { buildPreviewHtml } from "../../src/lib/preview";
import type { Plan } from "../../src/lib/schemas";

/**
 * Runtime smoke test, used by the eval harness and unit tests (never on the
 * server). Loads the generated app in jsdom, clicks every button once, and
 * records uncaught errors. Runs model-written code, so only use it locally.
 */
export interface RuntimeResult {
  ok: boolean;
  errors: string[];
  buttonsClicked: number;
  missingPlannedIds: string[];
}

export async function runtimeSmokeTest(files: Record<string, string>, plan?: Plan): Promise<RuntimeResult> {
  const errors: string[] = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (e) => {
    // jsdom does not implement canvas, media or layout; those aren't app bugs.
    if (/Not implemented|HTMLCanvasElement|getContext/i.test(e.message)) return;
    errors.push(e.message);
  });

  const dom = new JSDOM(buildPreviewHtml(files, { reporter: false }), {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    url: "https://preview.shipit.local/",
    virtualConsole,
  });
  const { window } = dom;
  window.addEventListener("error", (e) => errors.push(e.message));
  window.alert = () => {};
  window.confirm = () => true;
  window.prompt = () => "test";
  // Browser APIs jsdom lacks; a real browser has them, so a missing one isn't an app bug.
  if (!window.navigator.clipboard) {
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText: async () => {}, readText: async () => "" },
    });
  }
  const url = window.URL as unknown as Record<string, unknown>;
  if (typeof url.createObjectURL !== "function") url.createObjectURL = () => "blob:https://preview.shipit.local/x";
  if (typeof url.revokeObjectURL !== "function") url.revokeObjectURL = () => {};

  await new Promise((r) => setTimeout(r, 300));

  const buttons = [...window.document.querySelectorAll("button")];
  for (const b of buttons) {
    try {
      (b as HTMLButtonElement).click();
    } catch (err) {
      errors.push((err as Error).message);
    }
  }
  await new Promise((r) => setTimeout(r, 150));

  const missingPlannedIds = (plan?.uiElements ?? []).map((e) => e.id).filter((id) => !window.document.getElementById(id));
  window.close();
  return { ok: errors.length === 0, errors: [...new Set(errors)].slice(0, 10), buttonsClicked: buttons.length, missingPlannedIds };
}
