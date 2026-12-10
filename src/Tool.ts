import type { z } from "zod";
import type { ToolUseContext } from "./context/runtime.js";

export type ToolContentBlock =
  | { type: "text"; text: string }
  | {
      type: "image";
      data: string;
      mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
    };

export interface ToolResult {
  [key: string]: unknown;
  content: ToolContentBlock[];
  isError?: boolean;
}

export type ValidationResult = { result: true } | { result: false; message: string };

export function textResult(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

export function errorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

export type ToolShape = Record<string, z.ZodTypeAny>;

export interface ToolAnnotationsSpec {
  readOnly: boolean;
  destructive: boolean;
  idempotent: boolean;
  openWorld: boolean;
}

export interface ToolDef<TShape extends ToolShape = ToolShape> {
  name: string;
  title: string;
  description: string | ((ctx: ToolUseContext) => string);
  inputSchema: TShape | ((ctx: ToolUseContext) => TShape);
  isReadOnly: boolean;
  isDestructive: boolean;
  isIdempotent: boolean;
  openWorld: boolean;
  validateInput?: (
    input: z.infer<z.ZodObject<TShape>>,
    ctx: ToolUseContext
  ) => ValidationResult | Promise<ValidationResult>;
  call: (input: z.infer<z.ZodObject<TShape>>, ctx: ToolUseContext) => Promise<ToolResult>;
}

/** Agent-style tool factory enforcing consistent metadata and execution contracts. */
export function buildTool<TShape extends ToolShape>(def: ToolDef<TShape>): ToolDef<TShape> {
  return def;
}
