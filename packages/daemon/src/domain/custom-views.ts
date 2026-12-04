import type { Instant, TimeText } from "./time-values.js";
import type { QueueItems } from "./queue-items.js";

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

/** Operator-defined views and their execution; SQL and connection ownership live at the edge. */
export interface CustomViews {
  sharesQueueSnapshot(items: Pick<QueueItems, "sharesConnectionWith">): boolean;
  getByName(name: string): CustomView | null;
  getById(id: string): CustomView | null;
  list(): CustomView[];
  save(view: CustomViewWrite, mode: CustomViewSaveMode): void;
  delete(id: string): void;
  acceptsLimit(definition: string): boolean;
  runDefinition(definition: string, limit: number): Record<string, unknown>[];
  markEvaluated(id: string, at: Instant): void;
}
