import { timeTextOf, type Instant } from "../../src/domain/time-values.js";
import type { CustomView, CustomViewDefinitionVerdict, CustomViewSaveMode, CustomViewWrite, CustomViews } from "../../src/domain/custom-views.js";

/** In-memory fixture for storage and the explicitly supplied query recipe, not a SQL interpreter. */
export class FakeCustomViews implements CustomViews {
  private readonly views: Map<string, CustomView> = new Map();
  private closed = false;
  private missing = false;
  readonly executed: { definition: string; limit: number }[] = [];
  close(): void { this.closed = true; }
  dropTable(): void { this.missing = true; }
  private check(): void { if (this.closed || this.missing) throw new Error("custom views unavailable"); }
  getByName(name: string): CustomView | null { this.check(); const found = [...this.views.values()].find((view) => view.viewName === name); return found ? { ...found } : null; }
  getById(id: string): CustomView | null { this.check(); const found = this.views.get(id); return found ? { ...found } : null; }
  list(): CustomView[] { this.check(); return [...this.views.values()].sort((a, b) => Buffer.compare(Buffer.from(a.viewName), Buffer.from(b.viewName))).map((view) => ({ ...view })); }
  save(view: CustomViewWrite, mode: CustomViewSaveMode): void {
    this.check();
    if (mode === "update") {
      const old = this.views.get(view.viewId);
      if (old) this.views.set(view.viewId, { ...old, definition: view.definition, registeredBySession: view.registeredBySession, registeredAt: timeTextOf(view.registeredAt) });
    } else {
      if (this.views.has(view.viewId) || this.getByName(view.viewName)) throw new Error("duplicate custom view");
      this.views.set(view.viewId, { ...view, registeredAt: timeTextOf(view.registeredAt), lastEvaluatedAt: null });
    }
  }
  delete(id: string): void { this.check(); this.views.delete(id); }
  validateDefinition(): CustomViewDefinitionVerdict { this.check(); return "read-only"; }
  acceptsLimit(definition: string): boolean { return !definition.toLowerCase().includes("limit"); }
  runDefinition(definition: string, limit: number): Record<string, unknown>[] {
    if (this.closed) throw new Error("custom views unavailable");
    this.executed.push({ definition, limit });
    if (definition !== "SELECT 42 AS answer") throw new Error("unsupported fixture query");
    return [{ answer: 42 }];
  }
  markEvaluated(id: string, at: Instant): void {
    this.check(); const view = this.views.get(id); if (view) this.views.set(id, { ...view, lastEvaluatedAt: timeTextOf(at) });
  }
}
