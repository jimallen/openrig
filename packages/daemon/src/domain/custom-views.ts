import type { Instant, TimeText } from "./time-values.js";

export interface CustomView {
  viewId: string;
  viewName: string;
  definition: string;
  registeredBySession: string;
  registeredAt: TimeText;
  lastEvaluatedAt: TimeText | null;
}

export interface CustomViewWrite {
  viewId: string;
  viewName: string;
  definition: string;
  registeredBySession: string;
  registeredAt: Instant;
}

export type CustomViewSaveMode = "insert" | "update";

export type CustomViewDefinitionVerdict = "read-only" | "not-read-only" | "invalid";

export class CustomViewDefinitionError extends Error {
  readonly verdict: Exclude<CustomViewDefinitionVerdict, "read-only">;
  constructor(verdict: Exclude<CustomViewDefinitionVerdict, "read-only">) {
    super(verdict === "invalid" ? "custom view definition is invalid or contains multiple statements" : "custom view definition must be read-only");
    this.verdict = verdict;
  }
}

/** Operator-defined views and their execution; SQL and connection ownership live at the edge. */
export interface CustomViews {
  getByName(name: string): CustomView | null;
  getById(id: string): CustomView | null;
  list(): CustomView[];
  save(view: CustomViewWrite, mode: CustomViewSaveMode): void;
  delete(id: string): void;
  validateDefinition(definition: string): CustomViewDefinitionVerdict;
  acceptsLimit(definition: string): boolean;
  runDefinition(definition: string, limit: number): Record<string, unknown>[];
  markEvaluated(id: string, at: Instant): void;
}
