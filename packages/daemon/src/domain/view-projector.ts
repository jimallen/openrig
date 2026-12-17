import { parseInstant } from "./time-values.js";
import type { ProjectRead } from "./workspace/ports.js";
import { CustomViewDefinitionError, type CustomView, type CustomViews } from "./custom-views.js";
export type { CustomView } from "./custom-views.js";
import type { QueueItems } from "./queue-items.js";
import { TRANSITIONS_UNREADABLE_REASON, type QueueTransitions } from "./queue-transition-log.js";
import { qitemId as mintQitemId } from "./qitem-id.js";
import { derivePickup } from "./queue/ports.js";
import { DEFAULT_SETTINGS, type SettingsReader } from "./user-settings/ports.js";
import { ulid } from "ulid";
import { buildExecutionView, type ExecutionViewDeps } from "./execution-view.js";

/**
 * View projector (PL-004 Phase B; L5 View — read-only projections).
 *
 * Per PRD § L5 + slice IMPL § Guard Checkpoint Focus item 5+6:
 * - 6 built-in views over Phase A's queue_items + queue_transitions tables.
 * - Custom view registration via views_custom table.
 * - Read-only over Phase A state + Phase B state. NO writes to queue_items
 *   or queue_transitions from this module.
 * - Sub-100 ms latency target (per PRD § Acceptance Criteria); achieved by
 *   leaning on Phase A's existing indexes.
 * - Fixture rig exclusion default: rig names matching `^test-` or `^fixture-`
 *   are excluded; opt-in via OPENRIG_VIEW_INCLUDE_FIXTURES=1.
 *
 * Custom views in views_custom store a SQL string (`definition`) that the
 * projector executes as read-only queries. Operator-defined; no taxonomy enforced.
 *
 * Pattern mirrors Phase A's queue-repository.ts read-API shape.
 */

export const BUILT_IN_VIEW_NAMES = [
  "recently-active",
  "founder",
  "pod-load",
  "escalations",
  "held",
  "activity",
  // S04 (OPR.0.5.5.4) — the pickup lens: claimed rows with the DERIVED receipt.
  "pickup",
  // S27 (OPR.0.5.6.27) — the execution view: one derived JSON document
  // answering the six execution questions; needs setExecutionDeps wiring.
  "execution",
] as const;

export type BuiltInViewName = (typeof BUILT_IN_VIEW_NAMES)[number];

export interface ViewQueryResult {
  viewName: string;
  generatedAt: string;
  rows: Record<string, unknown>[];
  rowCount: number;
  /** Set only when the transition history behind the rows could not be read: a short named reason (never the store's own message or a path). Absent when every read answered, and for a store with no history at all. */
  transitionsUnreadable?: string;
}

interface ViewShowOptions {
  rig?: string | undefined;
  limit?: number | undefined;
  mission?: string | undefined;
  project?: ProjectRead | null;
}

export class ViewProjectorError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Outbound port for persisting view.changed rows without direct fan-out (the enclosing drain delivers them). */
export interface ViewChangeEventSink {
  persistViewChanged(viewName: string, cause: string): void;
}

export type ViewProjectorQueueItems = Pick<
  QueueItems,
  | "pickupQueueItemsForView"
  | "podLoadForView"
  | "recentQueueItemsForView"
  | "founderQueueItemsForView"
  | "escalationQueueItemsForView"
  | "heldQueueItemsForView"
>;

export interface ViewProjectorOptions {
  now?: () => Date;
  settings?: SettingsReader;
  includeFixtures?: boolean;
}

export class ViewProjector {
  private readonly customViews: CustomViews;
  private readonly viewChanges: ViewChangeEventSink;
  private readonly now: () => Date;
  /** The daemon's settings (the pickup stall threshold); DEFAULT_SETTINGS when absent (workspaces-6ul). */
  private readonly settings: SettingsReader;
  /** The queue's transition history, asked through its port (workspaces-b5qy): the pickup lens never reads the table itself. */
  private readonly transitions: QueueTransitions;
  private readonly items: ViewProjectorQueueItems;
  /** Fixture rigs (`@test-*`, `@fixture-*`) are shown only when the composition root says so (OPENRIG_VIEW_INCLUDE_FIXTURES=1 there). */
  private readonly includeFixtures: boolean;

  constructor(
    customViews: CustomViews,
    transitions: QueueTransitions,
    items: ViewProjectorQueueItems,
    viewChanges: ViewChangeEventSink,
    opts?: ViewProjectorOptions,
  ) {
    this.customViews = customViews;
    this.items = items;
    this.transitions = transitions;
    this.viewChanges = viewChanges;
    this.now = opts?.now ?? (() => new Date());
    this.settings = opts?.settings ?? DEFAULT_SETTINGS;
    this.includeFixtures = opts?.includeFixtures ?? false;
  }

  // S27 — execution-view wiring (startup calls this once the slices root
  // resolves; tests inject fixture roots and a pinned clock).
  private executionDeps: ExecutionViewDeps | null = null;
  setExecutionDeps(deps: ExecutionViewDeps): void {
    this.executionDeps = deps;
  }

  /**
   * Run a view by name. Built-in names (BUILT_IN_VIEW_NAMES) dispatch to
   * hardcoded SQL; other names dispatch to custom-view lookup.
   * Only execution is asynchronous; SQL views retain their synchronous API.
   */
  show(viewName: "execution", opts?: ViewShowOptions): Promise<ViewQueryResult>;
  show(viewName: Exclude<BuiltInViewName, "execution">, opts?: ViewShowOptions): ViewQueryResult;
  show(viewName: string, opts?: ViewShowOptions): ViewQueryResult | Promise<ViewQueryResult>;
  show(viewName: string, opts?: ViewShowOptions): ViewQueryResult | Promise<ViewQueryResult> {
    const limit = Math.max(1, Math.min(opts?.limit ?? 100, 1000));
    // S27 — the execution view is document-shaped (rows = [one JSON document])
    // and derives from fs/git/build-info legs beyond this class's SQL, so it
    // dispatches to its own module through the wired deps.
    if (viewName === "execution") {
      if (!this.executionDeps) {
        throw new ViewProjectorError(
          "view_query_failed",
          "execution view deps are not wired on this daemon (setExecutionDeps was never called)",
        );
      }
      const project = opts?.project;
      const deps = project
        ? { ...this.executionDeps, slicesRoot: () => project.missionsRoot }
        : this.executionDeps;
      return buildExecutionView(deps, { mission: opts?.mission, rig: opts?.rig, project: project?.id })
        .then(doc => ({ viewName: "execution", generatedAt: this.now().toISOString(), rows: [doc], rowCount: 1 }));
    }
    if ((BUILT_IN_VIEW_NAMES as readonly string[]).includes(viewName)) {
      return this.runBuiltIn(viewName as BuiltInViewName, opts?.rig, limit);
    }
    const custom = this.getCustomView(viewName);
    if (!custom) {
      throw new ViewProjectorError("view_not_found", `view '${viewName}' is not registered (built-in or custom)`);
    }
    return this.runCustom(custom, limit);
  }

  /** #586: whether showing this view binds `limit` into SQL. The execution view
   *  never reads it, a custom view with its own LIMIT keeps that one, and an
   *  unregistered name is refused before any SQL runs. */
  bindsLimit(viewName: string): boolean {
    if (viewName === "execution") return false;
    if ((BUILT_IN_VIEW_NAMES as readonly string[]).includes(viewName)) return true;
    const custom = this.getCustomView(viewName);
    return custom !== null && this.customViews.acceptsLimit(custom.definition);
  }

  list(): { builtIn: BuiltInViewName[]; custom: CustomView[] } {
    return { builtIn: [...BUILT_IN_VIEW_NAMES], custom: this.listCustomViews() };
  }

  private runBuiltIn(name: BuiltInViewName, rig: string | undefined, limit: number): ViewQueryResult {
    const viewOptions = { rig, includeFixtures: this.includeFixtures, limit };

    // S04 — the pickup lens post-processes through the ONE shared derivation rule
    // (derivePickup), never a second SQL copy of it: claimed live rows, oldest claim first,
    // each carrying pickup_state and (when stalled) the named pickup_evidence.
    if (name === "pickup") {
      const rows = this.items.pickupQueueItemsForView(viewOptions);
      // One rule for the history: a store without it answers empty from the port (an ordinary empty); a history that exists but cannot be read throws,
      // is named once on the result, and the rows are still served without it. At most `limit` claimed rows are read, so at most 2 x limit port calls.
      const transitionsState = { unreadable: false };
      const history = <T>(empty: T, read: () => T): T => {
        if (transitionsState.unreadable) return empty;
        try { return read(); } catch { transitionsState.unreadable = true; return empty; }
      };
      const projected = rows.map((r) => {
        const rawDestinationSession: unknown = r.destinationSession;
        const activity = this.executionDeps?.seatActivity?.getSeatStateBySession(String(rawDestinationSession));
        const id = mintQitemId(String(r.qitemId));
        const claimedAt = r.claimedAt.at;
        const postClaimMotion = claimedAt === null ? 0 : history(0, () => this.transitions.motionAfterClaim(id, claimedAt));
        const meaningful = history(null, () => this.transitions.lastMeaningfulOf(id));
        const meaningfulIsClaim = meaningful !== null && history(false, () => this.transitions.isClaimTransition(id, meaningful.id));
        const receipt = derivePickup({
          lastMeaningfulAt: meaningful?.at.text,
          lastMeaningfulIsClaim: meaningfulIsClaim,
          activity: activity?.activity, needsInput: activity?.needsInput.count,
          state: r.state,
          claimedAt: r.claimedAt.text,
          lastHeartbeat: r.lastHeartbeat?.text ?? null,
          postClaimMotionCount: postClaimMotion,
          now: this.now(),
        }, this.settings);
        return {
          qitem_id: r.qitemId, source_session: r.sourceSession, destination_session: r.destinationSession, state: r.state,
          claimed_at: r.claimedAt.text, last_heartbeat: r.lastHeartbeat?.text ?? null, ts_updated: r.updatedAt.text,
          post_claim_motion: postClaimMotion,
          pickup_state: receipt.state,
          ...(receipt.evidence ? { pickup_evidence: receipt.evidence } : {}),
        };
      });
      return {
        viewName: name, generatedAt: this.now().toISOString(), rows: projected, rowCount: projected.length,
        ...(transitionsState.unreadable ? { transitionsUnreadable: TRANSITIONS_UNREADABLE_REASON } : {}),
      };
    }

    if (name === "activity") {
      try {
        const rows = this.transitions.activityForView({ rig, includeFixtures: this.includeFixtures, limit }).map(r => ({
          transition_id: r.transitionId, qitem_id: r.qitemId, ts: r.ts.text, state: r.state,
          actor_session: r.actorSession, transition_note: r.transitionNote,
          destination_session: r.destinationSession, source_session: r.sourceSession,
        }));
        return { viewName: name, generatedAt: this.now().toISOString(), rows, rowCount: rows.length };
      } catch {
        return { viewName: name, generatedAt: this.now().toISOString(), rows: [], rowCount: 0, transitionsUnreadable: TRANSITIONS_UNREADABLE_REASON };
      }
    }

    if (name === "recently-active") {
      const rows = this.items.recentQueueItemsForView(viewOptions).map(r => ({ qitem_id: r.qitemId, source_session: r.sourceSession,
        destination_session: r.destinationSession, state: r.state, priority: r.priority, tier: r.tier, ts_updated: r.updatedAt.text, body: r.body }));
      return { viewName: name, generatedAt: this.now().toISOString(), rows, rowCount: rows.length };
    }
    if (name === "founder") {
      const rows = this.items.founderQueueItemsForView(viewOptions).map(r => ({ qitem_id: r.qitemId, source_session: r.sourceSession,
        destination_session: r.destinationSession, state: r.state, priority: r.priority, tier: r.tier, ts_updated: r.updatedAt.text }));
      return { viewName: name, generatedAt: this.now().toISOString(), rows, rowCount: rows.length };
    }
    if (name === "escalations") {
      const rows = this.items.escalationQueueItemsForView(viewOptions).map(r => ({ qitem_id: r.qitemId, source_session: r.sourceSession,
        destination_session: r.destinationSession, state: r.state, closure_reason: r.closureReason, closure_target: r.closureTarget, ts_updated: r.updatedAt.text }));
      return { viewName: name, generatedAt: this.now().toISOString(), rows, rowCount: rows.length };
    }
    if (name === "held") {
      const rows = this.items.heldQueueItemsForView(viewOptions).map(r => ({ qitem_id: r.qitemId, source_session: r.sourceSession,
        destination_session: r.destinationSession, state: r.state, blocked_on: r.blockedOn, ts_updated: r.updatedAt.text, body: r.body }));
      return { viewName: name, generatedAt: this.now().toISOString(), rows, rowCount: rows.length };
    }

    if (name === "pod-load") {
      const rows = this.items.podLoadForView(viewOptions).map(r => ({ pod: r.pod, active_count: r.activeCount }));
      return { viewName: name, generatedAt: this.now().toISOString(), rows, rowCount: rows.length };
    }
    // "execution" is intercepted in show(); a new name needs a dispatch case.
    throw new ViewProjectorError("view_query_failed", `built-in view '${name}' has no SQL dispatch case`);
  }

  private runCustom(view: CustomView, limit: number): ViewQueryResult {
    let rows: Record<string, unknown>[];
    try {
      rows = this.customViews.runDefinition(view.definition, limit);
    } catch (err) {
      if (err instanceof CustomViewDefinitionError) {
        throw new ViewProjectorError(err.verdict === "invalid" ? "view_definition_invalid" : "view_definition_not_read_only", err.message);
      }
      throw new ViewProjectorError(
        "view_query_failed",
        `custom view '${view.viewName}' query failed: ${(err as Error).message}`,
      );
    }
    this.customViews.markEvaluated(view.viewId, parseInstant(this.now().toISOString()));
    return {
      viewName: view.viewName,
      generatedAt: this.now().toISOString(),
      rows,
      rowCount: rows.length,
    };
  }

  /**
   * Register a custom view. UNIQUE on view_name; re-registration of the
   * same name updates the definition (operator-friendly: edit views.yaml,
   * re-register, get the new query).
   */
  registerCustomView(input: {
    viewName: string;
    definition: string;
    registeredBySession: string;
  }): CustomView {
    if ((BUILT_IN_VIEW_NAMES as readonly string[]).includes(input.viewName)) {
      throw new ViewProjectorError(
        "view_name_reserved",
        `view name '${input.viewName}' is a reserved built-in name; choose a different name`,
      );
    }
    const verdict = this.customViews.validateDefinition(input.definition);
    if (verdict !== "read-only") {
      const error = new CustomViewDefinitionError(verdict);
      throw new ViewProjectorError(verdict === "invalid" ? "view_definition_invalid" : "view_definition_not_read_only", error.message);
    }
    const existing = this.customViews.getByName(input.viewName);
    const registeredAt = parseInstant(this.now().toISOString());
    const viewId = existing?.viewId ?? ulid();
    this.customViews.save({ viewId, viewName: input.viewName, definition: input.definition,
      registeredBySession: input.registeredBySession, registeredAt }, existing ? "update" : "insert");
    return this.getCustomViewByIdOrThrow(viewId);
  }

  getCustomView(viewName: string): CustomView | null {
    return this.customViews.getByName(viewName);
  }

  listCustomViews(): CustomView[] {
    return this.customViews.list();
  }

  /**
   * Used by routes/views.ts to emit view.changed when underlying state
   * changes. Phase B does not auto-evaluate; callers (route SSE handlers)
   * subscribe to event-bus events and trigger this notify.
   */
  notifyViewChanged(viewName: string, cause: string): void {
    this.viewChanges.persistViewChanged(viewName, cause);
  }

  private getCustomViewByIdOrThrow(viewId: string): CustomView {
    const view = this.customViews.getById(viewId);
    if (!view) {
      throw new ViewProjectorError("view_not_found", `custom view ${viewId} not found after write`);
    }
    return view;
  }
}
