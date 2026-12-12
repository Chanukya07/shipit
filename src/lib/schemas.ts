import { z } from "zod";

/**
 * Every agent output has two definitions:
 *  - a JSON Schema sent to the model (strict structured outputs: all fields
 *    required, additionalProperties false), and
 *  - a Zod schema that re-validates the result on our side, with the
 *    semantic limits JSON Schema strict mode can't express.
 */

export const FILE_PATHS = ["index.html", "style.css", "app.js"] as const;
export type FilePath = (typeof FILE_PATHS)[number];

export const MAX_FILE_BYTES = 60_000;

// ---------- Planner ----------

export const PlanSchema = z.object({
  appName: z.string().min(1).max(60),
  summary: z.string().min(1).max(400),
  features: z.array(z.string().min(1)).min(2).max(8),
  uiElements: z
    .array(
      z.object({
        id: z.string().regex(/^[a-z][a-z0-9-]*$/, "ids must be kebab-case"),
        element: z.string().min(1),
        purpose: z.string().min(1),
      }),
    )
    .min(2)
    .max(20),
  acceptanceCriteria: z.array(z.string().min(1)).min(2).max(8),
  fileNotes: z.object({ html: z.string(), css: z.string(), js: z.string() }),
});
export type Plan = z.infer<typeof PlanSchema>;

export const PlanJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["appName", "summary", "features", "uiElements", "acceptanceCriteria", "fileNotes"],
  properties: {
    appName: { type: "string", description: "Short product name, 1-4 words." },
    summary: { type: "string", description: "One or two sentences describing the app." },
    features: { type: "array", items: { type: "string" }, description: "3-6 concrete user-facing features." },
    uiElements: {
      type: "array",
      description: "Every interactive or dynamic element. The coder must use these exact ids.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "element", "purpose"],
        properties: {
          id: { type: "string", description: "kebab-case DOM id, e.g. add-button" },
          element: { type: "string", description: "HTML tag, e.g. button, input, ul, canvas" },
          purpose: { type: "string" },
        },
      },
    },
    acceptanceCriteria: {
      type: "array",
      items: { type: "string" },
      description: "3-6 testable statements a reviewer can verify by reading the code.",
    },
    fileNotes: {
      type: "object",
      additionalProperties: false,
      required: ["html", "css", "js"],
      properties: { html: { type: "string" }, css: { type: "string" }, js: { type: "string" } },
    },
  },
} as const;

// ---------- Coder ----------

export const CodeSchema = z
  .object({
    files: z
      .array(
        z.object({
          path: z.enum(FILE_PATHS),
          content: z.string().min(1).max(MAX_FILE_BYTES),
        }),
      )
      .length(FILE_PATHS.length),
    notes: z.string(),
  })
  .refine((v) => new Set(v.files.map((f) => f.path)).size === FILE_PATHS.length, {
    message: `files must contain each of ${FILE_PATHS.join(", ")} exactly once`,
  });
export type CodeOutput = z.infer<typeof CodeSchema>;
export type GeneratedFile = CodeOutput["files"][number];

export const CodeJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["files", "notes"],
  properties: {
    files: {
      type: "array",
      description: "Exactly three files: index.html, style.css, app.js. Full contents, no placeholders.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "content"],
        properties: {
          path: { type: "string", enum: [...FILE_PATHS] },
          content: { type: "string" },
        },
      },
    },
    notes: { type: "string", description: "One or two sentences on what changed or how it works." },
  },
} as const;

// ---------- Reviewer ----------

export const ReviewSchema = z.object({
  passed: z.boolean(),
  criteria: z.array(z.object({ criterion: z.string(), met: z.boolean(), evidence: z.string() })),
  issues: z.array(
    z.object({
      severity: z.enum(["blocker", "minor"]),
      file: z.string(),
      description: z.string().min(1),
    }),
  ),
});
export type Review = z.infer<typeof ReviewSchema>;
export type Issue = Review["issues"][number];

export const ReviewJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["passed", "criteria", "issues"],
  properties: {
    passed: { type: "boolean", description: "true only if every acceptance criterion is met and there are no blockers." },
    criteria: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["criterion", "met", "evidence"],
        properties: {
          criterion: { type: "string" },
          met: { type: "boolean" },
          evidence: { type: "string", description: "Quote or point to the code that proves it." },
        },
      },
    },
    issues: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "file", "description"],
        properties: {
          severity: { type: "string", enum: ["blocker", "minor"] },
          file: { type: "string" },
          description: { type: "string" },
        },
      },
    },
  },
} as const;

// ---------- Static checks ----------

export interface CheckResult {
  name: string;
  passed: boolean;
  severity: "blocker" | "minor";
  details: string;
}
