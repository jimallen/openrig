import * as path from "node:path";
import type {
  AttentionDetail,
  AttentionHealthScopeNames,
  AttentionHealthSeatName,
  AttentionItem,
  AttentionProjectionDeps,
  AttentionRead,
  AttentionReadOptions,
} from "./attention-board.js";
import { compareStoredInstants } from "./time-values.js";
import { isHumanSeatSessionRef } from "./session-name.js";
import { isHumanAttention } from "./queue-repository.js";
import { qitemId as mintQitemId } from "./qitem-id.js";
import { seatsWaitingOnInput } from "./seats-waiting-on-input.js";
import { plainWords } from "./plain-words.js";
import { insideProject, type ProjectRead } from "./workspace/ports.js";
import { readMissionReadiness } from "./proof/ports.js";
import type { HealthSourceCoverage } from "./health/ports.js";

export const ATTENTION_QUEUE_LIMIT = 1000;
export const ATTENTION_DEPENDENTS_LIMIT = 100;
export const ATTENTION_MISSIONS_LIMIT = 200;
export const ATTENTION_WORKFLOWS_LIMIT = 200;
export const ATTENTION_WORKFLOW_TRAIL_LIMIT = 200;
export const ATTENTION_HEALTH_LIMIT = 200;

interface ParsedLifecycleBinding {
  readonly project: string | undefined;
  readonly mission: string | undefined;
  readonly sources: readonly { readonly kind: string; readonly path: string }[];
}

function nonEmpty(value: string | null | undefined): string | undefined {
  return value !== null && value !== undefined && value.length > 0 ? value : undefined;
}

function parseLifecycleBinding(binding: Record<string, unknown>): ParsedLifecycleBinding {
  const rawIdentity = binding["identity"];
  const identity = typeof rawIdentity === "object" && rawIdentity !== null && !Array.isArray(rawIdentity) ? rawIdentity : null;
  const projectVal = identity && "project" in identity ? identity.project : undefined;
  const missionVal = identity && "mission" in identity ? identity.mission : undefined;
  const rawSources = binding["sources"];
  const sources: { readonly kind: string; readonly path: string }[] = [];
  if (Array.isArray(rawSources)) {
    const rawList: readonly unknown[] = rawSources;
    for (const entry of rawList) {
      if (
        typeof entry === "object"
        && entry !== null
        && "kind" in entry
        && "path" in entry
        && typeof entry.kind === "string"
        && typeof entry.path === "string"
      ) {
        sources.push({ kind: entry.kind, path: entry.path });
      }
    }
  }
  return {
    project: typeof projectVal === "string" ? projectVal : undefined,
    mission: typeof missionVal === "string" ? missionVal : undefined,
    sources,
  };
}

/**
 * Passive cross-context operator attention projection over queue requests,
 * waiting seats, native proof judgments, manifest-bound workflow outcomes,
 * and material canonical health episodes.
 */
export class AttentionProjectionService {
  private readonly deps: AttentionProjectionDeps;

  constructor(deps: AttentionProjectionDeps) {
    this.deps = deps;
  }

  read(options?: AttentionReadOptions): AttentionRead {
    const wanted = options?.wantedItemId;
    const readAtInstant = this.deps.clock.now();
    const now = new Date(readAtInstant);
    const result: AttentionRead = {
      scope: "instance",
      readAt: readAtInstant,
      items: [],
      sources: [],
      detail: null,
      detailError: null,
    };

    const add = (
      item: AttentionItem,
      lines: () => string[],
      files: () => { label: string; path: string }[] = () => [],
    ): void => {
      if (!result.items.some((existing) => existing.id === item.id)) result.items.push(item);
      if (wanted === item.id) {
        const detail: AttentionDetail = { item, lines: lines(), files: files() };
        result.detail = detail;
      }
    };

    const unavailable = (source: string, error: unknown): void => {
      result.sources.push({
        source,
        state: "unavailable",
        detail: error instanceof Error ? error.message : String(error),
      });
    };

    let projects: readonly ProjectRead[] = [];
    try {
      projects = this.deps.listProjects();
      result.sources.push({
        source: "project catalog",
        state: "available",
        detail: "Exact catalog identities; unscoped requests remain instance facts.",
      });
    } catch (e) {
      unavailable("project catalog", e);
    }

    this.projectQueue(result, projects, wanted, add, unavailable);
    this.projectWaitingSeats(result, now, add, unavailable);
    this.projectProofOutcomes(result, projects, add, unavailable);
    this.projectBoundWorkflows(result, projects, add, unavailable);
    this.projectHealth(result, projects, add, unavailable);

    result.items.sort(
      (a, b) => a.kind.localeCompare(b.kind) || compareStoredInstants(a.at, b.at, "desc") || a.id.localeCompare(b.id),
    );
    if (wanted && !result.detail) {
      result.detailError = "Selected source is unavailable or outside the current source window. Return to Attention to refresh; absence is not resolution.";
    }
    return result;
  }

  private projectQueue(
    result: AttentionRead,
    projects: readonly ProjectRead[],
    wanted: string | undefined,
    add: (item: AttentionItem, lines: () => string[], files?: () => { label: string; path: string }[]) => void,
    unavailable: (source: string, error: unknown) => void,
  ): void {
    const queue = this.deps.queue;
    const posture = this.deps.posture;
    const probeLimit = ATTENTION_QUEUE_LIMIT + 1;
    try {
      if (!queue) throw new Error("Queue repository unavailable");
      const rows = queue.listAttention({ limit: probeLimit });
      result.sources.push({
        source: "queue",
        state: rows.length >= probeLimit ? "partial" : "available",
        detail: rows.length >= probeLimit
          ? `Attention query reached ${String(probeLimit)} rows; showing at most ${String(ATTENTION_QUEUE_LIMIT)}.`
          : "Open human-addressed requests and explicit human blockers; a human-gate tier alone is insufficient.",
      });
      const current = rows.slice(0, ATTENTION_QUEUE_LIMIT).filter(isHumanAttention);
      // Keep an opened request inspectable after its source is resolved, without
      // retaining it in the current Action required feed or inventing an inbox.
      const opened = wanted?.startsWith("queue:") ? queue.getById(mintQitemId(wanted.slice(6))) : null;
      const detailOnly = opened && !current.some((q) => q.qitemId === opened.qitemId) ? opened : null;
      for (const q of [...current, ...(detailOnly ? [detailOnly] : [])]) {
        const tags = [...new Set((q.tags ?? []).filter((t) => t.startsWith("project:")).map((t) => t.slice(8)))];
        const p = tags.length === 1 ? projects.find((proj) => proj.id === tags[0] && !proj.error) : undefined;
        const deps = queue.itemReads.openDependentsOf(q.qitemId);
        const unblocks = isHumanSeatSessionRef(q.blockedOn ?? "")
          ? nonEmpty(q.summary) ?? "The blocked task (inspect the request)"
          : deps.length
            ? deps.slice(0, ATTENTION_DEPENDENTS_LIMIT).map((d) => nonEmpty(d.summary) ?? "An unnamed dependent task").join("; ")
              + (deps.length > ATTENTION_DEPENDENTS_LIMIT ? "; more dependents omitted" : "")
            : "No dependent task recorded; inspect the request for its intended outcome.";
        const item: AttentionItem = {
          id: `queue:${q.qitemId}`,
          kind: "action",
          recipient: isHumanSeatSessionRef(q.destinationSession) ? q.destinationSession : q.blockedOn,
          summary: nonEmpty(q.summary) ?? q.body.trim().split(/\r?\n/).find(Boolean) ?? "Request summary unavailable",
          urgency: q.priority,
          unblocks,
          at: q.tsUpdated,
          scope: p ? `project ${p.id}` : "instance · project unknown",
          project: p ? { id: p.id, root: p.root } : null,
          source: `/api/queue/${encodeURIComponent(q.qitemId)}`,
        };
        add(
          item,
          () => {
            const mode = posture?.resolve({ qitemId: q.qitemId });
            return [
              "Request:",
              q.body,
              ...(q.humanDetail ? ["Supplemental detail:", q.humanDetail] : []),
              `State: ${q.state}`,
              `To: ${q.destinationSession}`,
              `From: ${q.sourceSession}`,
              `Blocked on: ${q.blockedOn ?? "none"}`,
              `Posture: ${mode?.posture ?? "unknown"} · ${mode?.reason ?? "posture source unavailable"}`,
              `Evidence reference: ${q.evidenceRef ?? "none recorded"}`,
              `Decision route: follow the correlated human request in Slack. Inspect: rig queue show ${q.qitemId} --full`,
              "Queue history (read/delivery is not approval):",
              ...queue.listTransitions(q.qitemId).map((t) => JSON.stringify(t)),
            ];
          },
          () => {
            if (!q.evidenceRef || (!path.isAbsolute(q.evidenceRef) && (!p || /^[a-z][a-z\d+.-]*:/i.test(q.evidenceRef)))) return [];
            const hash = q.evidenceRef.indexOf("#");
            const anchor = hash < 0 ? "" : q.evidenceRef.slice(hash);
            let file = hash < 0 ? q.evidenceRef : q.evidenceRef.slice(0, hash);
            if (!path.isAbsolute(file)) {
              if (!p) return [];
              file = path.resolve(p.root, file);
            }
            const resolved = this.deps.optionalRealPath?.(file);
            if (resolved !== undefined) file = resolved;
            return [{ label: "Request evidence", path: file + anchor }];
          },
        );
        if (q === detailOnly) result.items = result.items.filter((existing) => existing.id !== item.id);
      }
    } catch (e) {
      unavailable("queue", e);
    }
  }

  private projectWaitingSeats(
    result: AttentionRead,
    now: Date,
    add: (item: AttentionItem, lines: () => string[], files?: () => { label: string; path: string }[]) => void,
    unavailable: (source: string, error: unknown) => void,
  ): void {
    // workspaces-neg: a seat stopped on a permission prompt or a question needs the human too. One action per seat, decided by the
    // rule the rig attention count uses, so the Feed, the seat detail and the rig table agree about the same seat.
    try {
      const { queue, board, seatActivity } = this.deps;
      if (!queue) throw new Error("Seat inventory unavailable");
      if (!seatActivity.hasArbitrated && !seatActivity.hasHook) throw new Error("Seat activity sources unavailable");
      const rigIds = new Set(board.activeRigIds());
      const seats = [...this.deps.seatInventory().ofRigs(rigIds).values()].flat();
      const waiting = seatsWaitingOnInput(seats, seatActivity, now);
      const missing = [
        ...(seatActivity.hasArbitrated ? [] : ["the arbitrated seat state"]),
        ...(seatActivity.hasHook ? [] : ["the runtime hook record"]),
      ];
      result.sources.push({
        source: "seats",
        state: missing.length ? "partial" : "available",
        detail: `Seats of current rigs in a state the rig table ranks above needs-input (failed, launch blocked, attention required, held, model-error), listed as that state, and seats stopped waiting on input (a permission prompt, a question): the arbitrated seat state first, the seat's fresh runtime hook otherwise.${missing.length ? ` Not read: ${missing.join(", ")}.` : ""}`,
      });
      for (const w of waiting) {
        if (w.kind === "model-error") {
          const item: AttentionItem = {
            id: `seat:${w.nodeId}`,
            kind: "action",
            recipient: null,
            summary: `${w.sessionName} is ${w.reason}`,
            urgency: "model-error",
            unblocks: `${w.sessionName}'s model requests keep failing until its provider or account is fixed.`,
            at: w.since,
            scope: `rig ${w.rigName}`,
            project: null,
            source: `/api/rigs/${encodeURIComponent(w.rigId)}/nodes`,
          };
          add(item, () => [
            `Seat: ${w.sessionName} (${w.logicalId}, runtime ${w.runtime ?? "unknown"})`,
            `State: ${w.reason}`,
            `Decided by: ${w.decidedBy}`,
            `Inspect: rig capture ${w.sessionName}`,
          ]);
          continue;
        }
        if (w.kind !== "needs-input") {
          const trimmedErr = w.latestError?.trim();
          const error = trimmedErr !== undefined && trimmedErr.length > 0 ? trimmedErr : null;
          const said = {
            failed: { state: "launch failed", urgency: "failed", unblocks: "launch; the seat does not run until it is launched again" },
            "launch-blocked": { state: "launch is blocked", urgency: "blocked", unblocks: "launch; the seat does not run until its cause is fixed" },
            "attention-required": { state: "needs attention", urgency: "attention-required", unblocks: "seat; it is not trusted to run until this is resolved" },
            held: { state: "is held", urgency: "held", unblocks: "seat; it does not run until the hold is released (an operator decision)" },
          }[w.kind];
          const why = w.kind === "attention-required" || w.kind === "held"
            ? w.reason
            : error?.split(/\r?\n/)[0] ?? (w.kind === "failed" ? "no error was recorded" : "the launch did not complete; no error was recorded");
          const item: AttentionItem = {
            id: `seat:${w.nodeId}`,
            kind: "action",
            recipient: null,
            summary: `${w.sessionName} ${said.state}: ${why}`,
            urgency: said.urgency,
            unblocks: `${w.sessionName}'s ${said.unblocks}.`,
            at: w.since,
            scope: `rig ${w.rigName}`,
            project: null,
            source: `/api/rigs/${encodeURIComponent(w.rigId)}/nodes`,
          };
          add(item, () => [
            `Seat: ${w.sessionName} (${w.logicalId}, runtime ${w.runtime ?? "unknown"})`,
            `State: ${w.reason}`,
            `Error: ${error ?? "none recorded"}`,
            `Decided by: ${w.decidedBy}`,
            `Inspect: rig capture ${w.sessionName}`,
          ]);
          continue;
        }
        const summary = w.question ? `${w.sessionName} is waiting on a question to the human` : `${w.sessionName} needs input: ${plainWords(w.reason)}`;
        const item: AttentionItem = {
          id: `seat:${w.nodeId}`,
          kind: "action",
          recipient: null,
          summary,
          urgency: "needs-input",
          unblocks: `${w.sessionName}'s current turn; the seat does nothing until it is answered.`,
          at: w.since,
          scope: `rig ${w.rigName}`,
          project: null,
          source: `/api/rigs/${encodeURIComponent(w.rigId)}/nodes`,
        };
        add(item, () => [
          `Seat: ${w.sessionName} (${w.logicalId}, runtime ${w.runtime ?? "unknown"})`,
          `Reason: ${plainWords(w.reason)}`,
          `Since: ${w.since ?? "not dated by its source"}`,
          `Decided by: ${w.decidedBy}`,
          `Answer: in the seat's own terminal${w.attach ? ` (${w.attach})` : ""}. This item clears when the seat moves on; reading it answers nothing.`,
          `Inspect: rig capture ${w.sessionName}`,
        ]);
      }
    } catch (e) {
      unavailable("seats", e);
    }
  }

  private projectProofOutcomes(
    result: AttentionRead,
    projects: readonly ProjectRead[],
    add: (item: AttentionItem, lines: () => string[], files?: () => { label: string; path: string }[]) => void,
    unavailable: (source: string, error: unknown) => void,
  ): void {
    const posture = this.deps.posture;
    for (const p of projects) {
      const source = `proof: project ${p.id}`;
      try {
        if (p.error) throw new Error(p.error);
        const reader = this.deps.projectReader();
        insideProject(reader, p.root, p.missionsRoot);
        const listing = reader.readDirectory(p.missionsRoot);
        if (listing.kind !== "listed") throw new Error(listing.message);
        const missions = listing.entries.filter((entry) => entry.kind !== "file");
        result.sources.push({
          source,
          state: missions.length > ATTENTION_MISSIONS_LIMIT ? "partial" : "available",
          detail: `Native outcome judgments by mission/slice; no completion inferred from queue state. At most ${String(ATTENTION_MISSIONS_LIMIT)} missions.`,
        });
        for (const entry of missions.slice(0, ATTENTION_MISSIONS_LIMIT)) {
          try {
            const dir = this.deps.resolveMissionDir(p, entry.name);
            const mission = readMissionReadiness(dir, this.deps.proofFs);
            if (mission.issues.length) {
              result.sources.push({ source: `${source}/${entry.name}`, state: "partial", detail: mission.issues.join("; ") });
            }
            for (const slice of mission.slices) {
              const ready = slice.readiness;
              if (ready.issues.length) {
                result.sources.push({ source: `${source}/${entry.name}/${slice.scope}`, state: "partial", detail: ready.issues.join("; ") });
              }
              for (const proof of ready.items) {
                if (!proof.judgment) continue;
                const j = proof.judgment;
                const scope = `${entry.name}/slices/${slice.scope}`;
                const item: AttentionItem = {
                  id: `proof:${p.id}:${scope}:${proof.id}`,
                  kind: "update",
                  summary: `${proof.text} · ${proof.state}`,
                  urgency: "outcome",
                  unblocks: null,
                  at: j.at,
                  scope: `project ${p.id} · ${scope}`,
                  project: { id: p.id, root: p.root },
                  source: path.resolve(dir, "slices", slice.scope, proof.source.file),
                };
                add(
                  item,
                  () => [
                    `Current proof state: ${proof.state} · ${proof.reason}`,
                    `Slice readiness: ${ready.state}; mission readiness: ${mission.state}. Readiness does not itself close a mission.`,
                    `Judged by: ${j.actor} at ${j.at}`,
                    `Reason: ${j.reason}`,
                    `Posture: ${posture?.resolve({ projectId: p.id, missionId: entry.name })?.posture ?? "unknown"}; attributed proof does not grant additional authority.`,
                    `Evidence: ${j.evidence.map((e) => `${e.ref} (sha256 ${e.sha256})`).join("; ")}`,
                    "Judgment history:",
                    ...ready.history.filter((h) => h.itemId === proof.id).map((h) => `${h.verdict} · ${h.id} · previous ${h.previous ?? "none"} · ${h.ref}`),
                  ],
                  () => [
                    { label: "Outcome contract", path: item.source },
                    ...ready.history.filter((h) => h.itemId === proof.id).map((h) => ({ label: `Judgment: ${h.verdict}`, path: path.resolve(p.root, h.ref) })),
                  ],
                );
              }
            }
          } catch (e) {
            unavailable(`${source}/${entry.name}`, e);
          }
        }
      } catch (e) {
        unavailable(source, e);
      }
    }
  }

  private projectBoundWorkflows(
    result: AttentionRead,
    projects: readonly ProjectRead[],
    add: (item: AttentionItem, lines: () => string[], files?: () => { label: string; path: string }[]) => void,
    unavailable: (source: string, error: unknown) => void,
  ): void {
    const posture = this.deps.posture;
    try {
      if (!this.deps.queue) throw new Error("Workflow repository unavailable");
      const ids = this.deps.board.recentBoundWorkflowIds();
      const workflowInstances = this.deps.workflowInstances;
      const workflowStepTrails = this.deps.workflowStepTrails;
      if (!workflowInstances || !workflowStepTrails) throw new Error("Workflow stores unavailable");
      result.sources.push({
        source: "mission outcomes",
        state: ids.length > ATTENTION_WORKFLOWS_LIMIT ? "partial" : "available",
        detail: `At most ${String(ATTENTION_WORKFLOWS_LIMIT)} manifest-bound workflows; attributed terminal receipts, with current workflow state. Unbound historical workflows are excluded.`,
      });
      for (const id of ids.slice(0, ATTENTION_WORKFLOWS_LIMIT)) {
        const instance = workflowInstances.findById(id);
        if (!instance) throw new Error(`workflow instance ${id} not found`);
        if (!instance.lifecycleBinding) throw new Error(`Bound workflow ${id} is missing lifecycle binding`);
        const binding = parseLifecycleBinding(instance.lifecycleBinding);
        const p = projects.find((proj) => proj.id === binding.project && !proj.error);
        if (!p || !binding.mission) continue;
        const missionId = binding.mission;
        const mission = this.deps.resolveMissionDir(p, missionId);
        const hasProjectManifest = binding.sources.some((s) => s.kind === "project" && s.path === path.join(p.root, "project.yaml"));
        const hasMissionManifest = binding.sources.some((s) => s.kind === "mission" && s.path === path.join(mission, "mission.yaml"));
        if (!hasProjectManifest || !hasMissionManifest) continue;
        const history = workflowStepTrails
          .listNewestFirst(id, ATTENTION_WORKFLOW_TRAIL_LIMIT + 1)
          .map((entry) => ({ ...entry, closedAt: entry.closedAt.text }));
        const receipt = history.find((t) => t.closureReason === "done" || t.closureReason === "failed");
        if (!receipt) continue;
        const item: AttentionItem = {
          id: `workflow:${id}`,
          kind: "update",
          summary: `${missionId}: ${receipt.stepId} ${receipt.closureReason} · workflow ${instance.status}`,
          urgency: "outcome",
          unblocks: null,
          at: receipt.closedAt,
          scope: `project ${p.id} · mission ${missionId}`,
          project: { id: p.id, root: p.root },
          source: `/api/workflow/${encodeURIComponent(id)}/trace`,
        };
        add(
          item,
          () => [
            `Current workflow state: ${instance.status}; a step receipt alone does not complete the mission.`,
            `Posture: ${posture?.resolve({ projectId: p.id, missionId })?.posture ?? "unknown"}`,
            `Actor: ${receipt.actorSession}`,
            `Outcome evidence: ${JSON.stringify(receipt.closureEvidence)}`,
            `Workflow history${history.length > ATTENTION_WORKFLOW_TRAIL_LIMIT ? ` (partial: ${String(ATTENTION_WORKFLOW_TRAIL_LIMIT)} retained entries shown)` : ""}:`,
            ...history.slice(0, ATTENTION_WORKFLOW_TRAIL_LIMIT).map((t) => JSON.stringify(t)),
          ],
          () => [{ label: "Mission authority", path: path.join(mission, "mission.yaml") }],
        );
      }
    } catch (e) {
      unavailable("mission outcomes", e);
    }
  }

  private projectHealth(
    result: AttentionRead,
    projects: readonly ProjectRead[],
    add: (item: AttentionItem, lines: () => string[], files?: () => { label: string; path: string }[]) => void,
    unavailable: (source: string, error: unknown) => void,
  ): void {
    try {
      const service = this.deps.healthProjection;
      if (!service) throw new Error("Health projection unavailable");
      // Canonical episodes supply status and observation time, including retained
      // clears. No liveness stream, inferred transition or new retention store.
      const records = service.records().filter((r) => service.isMaterial(r));
      const coverage = service.coverage();
      const unavailableSource = coverage.some((s) => s.status === "unavailable");
      // A "notice" row (assessed, nothing missing) is neither unavailable nor partial: it never reaches this list.
      const partial = coverage.filter((s): s is Exclude<HealthSourceCoverage, { status: "notice" }> => s.partial);
      result.sources.push({
        source: "health",
        state: unavailableSource ? "unavailable" : records.length > ATTENTION_HEALTH_LIMIT || partial.length ? "partial" : "available",
        detail: [
          `Material canonical episodes (including retained clears), at most ${String(ATTENTION_HEALTH_LIMIT)}. Source retention bounds apply; absence is not proof of recovery.`,
          ...partial.map((s) =>
            s.status === "unavailable"
              ? `${s.source}: unavailable — ${s.reason}`
              : `${s.source}: partial — evaluated ${String(s.evaluated)} of ${String(s.total)} ${s.unit}; ${String(s.omitted)} omitted (limit ${String(s.limit)}, ${s.order}).`,
          ),
        ].join(" "),
      });
      // workspaces-9cx: the scope names its rig and seat from their records. The seat names for every rig the shown scopes name
      // come from ONE inventory build (verify-sec: one build per rig cost 201 builds for 200 rigs); a rig's name is a point read.
      const shown = records.slice(0, ATTENTION_HEALTH_LIMIT);
      const seatScopeRigs = new Set(shown.flatMap((r) => (r.scope.type === "seat" ? [r.scope.rigId] : [])));
      const seatsByRig: Map<string, Map<string, AttentionHealthSeatName>> = new Map();
      if (this.deps.queue) {
        for (const [rigId, entries] of this.deps.seatInventory().ofRigs(seatScopeRigs)) {
          seatsByRig.set(rigId, new Map(entries.map((n) => [n.nodeId, { sessionName: n.canonicalSessionName, logicalId: n.logicalId }])));
        }
      }
      const rigNames: Map<string, string | null> = new Map();
      const names: AttentionHealthScopeNames = {
        rigName: (id) => {
          if (!rigNames.has(id)) rigNames.set(id, this.deps.queue ? this.deps.board.rigName(id) : null);
          return rigNames.get(id) ?? null;
        },
        seat: (rigId, seatId) => seatsByRig.get(rigId)?.get(seatId) ?? null,
      };
      for (const r of shown) {
        const projectId = "projectId" in r.scope ? r.scope.projectId : undefined;
        const p = projects.find((proj) => proj.id === projectId && !proj.error);
        const item: AttentionItem = {
          id: `health:${r.id}`,
          kind: "update",
          summary: `${r.summary} · ${r.status}`,
          urgency: r.severity,
          unblocks: null,
          at: r.lastObservedAt,
          scope: `instance health · ${service.describeScope(r.scope, names)}`,
          project: p ? { id: p.id, root: p.root } : null,
          source: `/api/health/${encodeURIComponent(r.id)}`,
        };
        add(item, () => [
          `Status: ${r.status}; first observed ${r.startedAt ?? "unknown"}; last observed ${r.lastObservedAt ?? "unknown"}`,
          `Freshness: ${r.freshness.state}; ${r.indeterminateReason ?? ""}`,
          `Posture: ${r.operatingPosture?.posture ?? "unknown"} · ${r.operatingPosture?.reason ?? "not supplied by source"}`,
          r.explanation,
          r.suggestedInspection,
          `Threshold: ${r.threshold}`,
          "Canonical source and bounded evidence:",
          JSON.stringify(r, null, 2),
        ]);
      }
    } catch (e) {
      unavailable("health", e);
    }
  }
}
