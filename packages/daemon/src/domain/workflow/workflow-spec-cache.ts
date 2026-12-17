// PL-004 Phase D: workflow spec cache (read-through from markdown/YAML
// to SQLite workflow_specs).
//
// Workflow specs are workspace-surface (markdown/YAML files on disk;
// human-authored). Daemon reads them lazily and caches in
// workflow_specs for fast lookup. Cache invalidation: source_hash on
// the spec file content; on next read, if the hash differs, re-cache.
//
// Workspace-surface reconciliation contract (per PRD § Workspace-
// surface reconciliation): valid operator edits to spec files win
// at next read; the cache is never the source of truth.

import { setOff } from "../active-occupant.js";
import { createHash } from "node:crypto";
import { ulid } from "ulid";
import { RowColumnReader } from "../unreadable-row.js";
import { parse as parseYaml } from "yaml";
import { validateGuardedExecGuard } from "../edg/ports.js";
import { instantOf } from "../time-values.js";
import { GUARDED_EXEC_LIMITS } from "./workflow-guarded-exec-policy.js";
import type { WorkflowGuardedExecOutcome, WorkflowGuardedExecSpec, WorkflowRoleSpec, WorkflowSpec, WorkflowSpecRow } from "./workflow-types.js";
import {
  WORKFLOW_AGENT_HARNESSES, WORKFLOW_EXIT_KINDS, WORKFLOW_GUARDED_EXEC_DEFAULT_EXITS, WORKFLOW_STEP_EXECUTORS,
} from "./workflow-types.js";
import {
  isWorkflowSpecPrunable,
  pinOfSpecVersion,
  RETAINED_STATUS,
  storedSpecIdentity,
  type SpecVersionPin,
  type StoredWorkflowSpec,
  type WorkflowSpecs,
  type WorkflowSpecWrite,
} from "./workflow-specs.js";

export { RETAINED_STATUS };

export class WorkflowSpecError extends Error {
  public readonly code: string;
  public readonly details: Record<string, unknown> | undefined;
  constructor(
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.code = code;
    this.details = details;
    this.name = "WorkflowSpecError";
  }
}

/**
 * OPR.0.4.6.WF1 FR-7 — THE closed keysets, EXPORTED as named
 * constants: parseWorkflowSpec is the ONLY seam that sees raw keys
 * (the validator operates on the typed spec and can never see dropped
 * keys), so unknown-key rejection lands here — and WF-2's new fields
 * (next_hop.on / harness / host / gate) EXTEND these constants rather
 * than re-plumbing the parser.
 */
export const WORKFLOW_TOP_LEVEL_KEYS = [
  "id",
  "version",
  "objective",
  "target",
  "entry",
  "roles",
  "steps",
  "invariants",
  "closure",
  "loop_guards",
  // OPR.0.4.6.WF5 FR-2: the maturity dial's spec-declared routing surface.
  "exception_routing",
  "coordination_terminal_turn_rule",
  "context_refs",
] as const;
export const WORKFLOW_STEP_KEYS = [
  "id",
  "actor_role",
  "objective",
  "allowed_exits",
  "re_present_after_seconds",
  "re_present_max_seconds",
  "next_hop",
  // OPR.0.4.6.WF2: `gates` is deliberately NOT in this list — it is
  // REMOVED with a specific migration error (checked before the
  // unknown-key sweep so authors get the what/why/fix, not a generic
  // unknown-key rejection).
  "harness",
  "host",
  "gate",
  "depends_on",
  "acceptance",
  "executor",
  "guarded_exec",
] as const;
export const WORKFLOW_GUARDED_EXEC_KEYS: readonly ["argv", "timeout_ms", "outcomes", "default_exit", "fallback_role"] = [
  "argv",
  "timeout_ms",
  "outcomes",
  "default_exit",
  "fallback_role",
] as const;
export const WORKFLOW_GUARDED_EXEC_OUTCOME_KEYS: readonly ["guard", "exit", "summary"] = [
  "guard",
  "exit",
  "summary",
] as const;
export const WORKFLOW_ROLE_KEYS = ["skill_refs", "preferred_targets"] as const;
export const WORKFLOW_NEXT_HOP_KEYS = ["mode", "suggested_roles", "on"] as const;
export const WORKFLOW_GATE_KEYS = ["target", "summary", "evidence_ref"] as const;
export const WORKFLOW_ACCEPTANCE_KEYS = ["candidate", "verdicts", "evidence_ref"] as const;
export const WORKFLOW_TARGET_KEYS = ["rig"] as const;
export const WORKFLOW_ENTRY_KEYS = ["role"] as const;
export const WORKFLOW_INVARIANTS_KEYS = [
  "continuation_required",
  "allowed_exits",
  "preserve_lineage",
  "closure_required",
] as const;
export const WORKFLOW_CLOSURE_KEYS = ["success", "degraded", "failed"] as const;
export const WORKFLOW_LOOP_GUARDS_KEYS = ["max_hops", "spawn_budget"] as const;
/** OPR.0.4.6.WF5 FR-2: the dial grammar keyset (WF-2 strictness rail —
 *  unknown keys reject loud naming this set). */
export const WORKFLOW_EXCEPTION_ROUTING_KEYS = [
  "default",
  "orchestrator_role",
  "classes",
] as const;

/** FR-7: reject unknown keys loud (what/why/fix) instead of the
 *  pre-0.4.6 silent drop. Applied only to object-shaped nodes; shape
 *  errors on non-objects stay the concern of the existing checks. */
function rejectUnknownKeys(
  node: unknown,
  allowed: readonly string[],
  path: string,
  sourcePath: string,
): void {
  if (!node || typeof node !== "object" || Array.isArray(node)) return;
  for (const key of Object.keys(node)) {
    if (!allowed.includes(key)) {
      throw new WorkflowSpecError(
        "spec_unknown_key",
        `workflow spec at ${sourcePath}: unknown key "${key}" at ${path}. Allowed keys: [${allowed.join(", ")}]. Unknown keys were silently DROPPED before 0.4.6 (the spec looked accepted while the field did nothing); they now fail loud — remove the key or fix its spelling.`,
        { sourcePath, path, key, allowed: [...allowed] },
      );
    }
  }
}

/**
 * Parse a workflow spec from raw YAML content. The POC fixture shape
 * wraps everything under a top-level `workflow:` key:
 *
 *   workflow:
 *     id: ...
 *     version: ...
 *     roles: { ... }
 *     steps: [ ... ]
 *
 * Returns the parsed spec or throws WorkflowSpecError on malformed
 * YAML / missing required fields. FR-7: unknown keys at every level
 * are rejected loud against the exported closed keysets above.
 */
export function parseWorkflowSpec(rawYaml: string, sourcePath: string): WorkflowSpec {
  let parsed: unknown;
  try {
    parsed = parseYaml(rawYaml);
  } catch (err) {
    throw new WorkflowSpecError(
      "spec_yaml_invalid",
      `workflow spec at ${sourcePath} could not be parsed as YAML: ${err instanceof Error ? err.message : String(err)}`,
      { sourcePath },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new WorkflowSpecError(
      "spec_shape_invalid",
      `workflow spec at ${sourcePath} must be a YAML mapping with a top-level 'workflow:' key`,
      { sourcePath },
    );
  }
  const root = parsed as Record<string, unknown>;
  const wf = root["workflow"] as Record<string, unknown> | undefined;
  if (!wf || typeof wf !== "object" || Array.isArray(wf)) {
    throw new WorkflowSpecError(
      "spec_shape_invalid",
      `workflow spec at ${sourcePath} is missing the top-level 'workflow:' key`,
      { sourcePath },
    );
  }
  if (typeof wf["id"] !== "string" || wf["id"].length === 0) {
    throw new WorkflowSpecError(
      "spec_field_missing",
      `workflow spec at ${sourcePath} is missing required field workflow.id`,
      { sourcePath, field: "workflow.id" },
    );
  }
  if (wf["version"] === undefined || wf["version"] === null) {
    throw new WorkflowSpecError(
      "spec_field_missing",
      `workflow spec at ${sourcePath} is missing required field workflow.version`,
      { sourcePath, field: "workflow.version" },
    );
  }
  if (!Array.isArray(wf["steps"]) || wf["steps"].length === 0) {
    throw new WorkflowSpecError(
      "spec_field_missing",
      `workflow spec at ${sourcePath} requires at least one step in workflow.steps[]`,
      { sourcePath, field: "workflow.steps" },
    );
  }
  if (!wf["roles"] || typeof wf["roles"] !== "object" || Array.isArray(wf["roles"])) {
    throw new WorkflowSpecError(
      "spec_field_missing",
      `workflow spec at ${sourcePath} requires a workflow.roles mapping`,
      { sourcePath, field: "workflow.roles" },
    );
  }

  // FR-7: strict unknown-key rejection at every level — INCLUDING the
  // document root (guard blocker 2 recipe): only `workflow:` may sit
  // at the YAML root; a stray root sibling was silently ignored.
  rejectUnknownKeys(root, ["workflow"], "(document root)", sourcePath);
  rejectUnknownKeys(wf, WORKFLOW_TOP_LEVEL_KEYS, "workflow", sourcePath);

  // FR-6/FR-7 (guard blocker 2): loop_guards SHAPE validation at the
  // raw seam. A nonnumeric max_hops would sanction a cycle at
  // validation while the runtime comparison coerces to NaN and never
  // trips — reopening the unbounded-loop class. Reject loud here, the
  // only place that sees the raw value.
  if (wf["loop_guards"] && typeof wf["loop_guards"] === "object" && !Array.isArray(wf["loop_guards"])) {
    const lg = wf["loop_guards"] as Record<string, unknown>;
    // Normalize YAML `key: null` to ABSENT — a null that survived into
    // the typed spec would coerce to 0 in the projection comparison
    // and trip every first handoff.
    if (lg["max_hops"] === null) delete lg["max_hops"];
    if (lg["spawn_budget"] === null) delete lg["spawn_budget"];
    if (lg["max_hops"] !== undefined) {
      if (typeof lg["max_hops"] !== "number" || !Number.isInteger(lg["max_hops"]) || lg["max_hops"] < 1) {
        throw new WorkflowSpecError(
          "spec_field_invalid",
          `workflow spec at ${sourcePath}: workflow.loop_guards.max_hops must be an integer >= 1 (got ${JSON.stringify(lg["max_hops"])}). A non-numeric or non-positive guard can never trip at projection, so it cannot sanction a cycle — fix the value or remove the key.`,
          { sourcePath, field: "workflow.loop_guards.max_hops", value: lg["max_hops"] },
        );
      }
    }
    if (lg["spawn_budget"] !== undefined) {
      if (typeof lg["spawn_budget"] !== "number" || !Number.isInteger(lg["spawn_budget"]) || lg["spawn_budget"] < 0) {
        throw new WorkflowSpecError(
          "spec_field_invalid",
          `workflow spec at ${sourcePath}: workflow.loop_guards.spawn_budget must be an integer >= 0 (got ${JSON.stringify(lg["spawn_budget"])}).`,
          { sourcePath, field: "workflow.loop_guards.spawn_budget", value: lg["spawn_budget"] },
        );
      }
    }
  }
  // OPR.0.4.6.WF5 FR-2: the dial grammar at the raw seam. Positions are
  // the closed value space; classes keys are the closed FR-1 class set
  // MINUS human_gate_trip (intrinsically human-only — a config line
  // claiming otherwise would silently lie, so it rejects loud).
  if (wf["exception_routing"] !== undefined) {
    const er = wf["exception_routing"];
    if (!er || typeof er !== "object" || Array.isArray(er)) {
      throw new WorkflowSpecError(
        "spec_field_invalid",
        `workflow spec at ${sourcePath}: workflow.exception_routing must be a mapping (got ${JSON.stringify(er)}). Declare default / orchestrator_role / classes, or remove the key for the host-default → orchestrator-first chain.`,
        { sourcePath, field: "workflow.exception_routing" },
      );
    }
    rejectUnknownKeys(er, WORKFLOW_EXCEPTION_ROUTING_KEYS, "workflow.exception_routing", sourcePath);
    const erm = er as Record<string, unknown>;
    const validPosition = (v: unknown): boolean => v === "orchestrator" || v === "human_only";
    if (erm["default"] !== undefined && !validPosition(erm["default"])) {
      throw new WorkflowSpecError(
        "spec_field_invalid",
        `workflow spec at ${sourcePath}: workflow.exception_routing.default must be "orchestrator" or "human_only" (got ${JSON.stringify(erm["default"])}).`,
        { sourcePath, field: "workflow.exception_routing.default", value: erm["default"] },
      );
    }
    if (erm["orchestrator_role"] !== undefined && (typeof erm["orchestrator_role"] !== "string" || erm["orchestrator_role"].length === 0)) {
      throw new WorkflowSpecError(
        "spec_field_invalid",
        `workflow spec at ${sourcePath}: workflow.exception_routing.orchestrator_role must be a non-empty declared role name (got ${JSON.stringify(erm["orchestrator_role"])}). Role EXISTENCE is the validator's graph check.`,
        { sourcePath, field: "workflow.exception_routing.orchestrator_role", value: erm["orchestrator_role"] },
      );
    }
    if (erm["classes"] !== undefined) {
      const cls = erm["classes"];
      if (!cls || typeof cls !== "object" || Array.isArray(cls)) {
        throw new WorkflowSpecError(
          "spec_field_invalid",
          `workflow spec at ${sourcePath}: workflow.exception_routing.classes must be a mapping of exception class → position (got ${JSON.stringify(cls)}).`,
          { sourcePath, field: "workflow.exception_routing.classes" },
        );
      }
      for (const [k, v] of Object.entries(cls as Record<string, unknown>)) {
        if (k === "human_gate_trip") {
          throw new WorkflowSpecError(
            "spec_field_invalid",
            `workflow spec at ${sourcePath}: workflow.exception_routing.classes.human_gate_trip is not configurable — a human gate is intrinsically human-only (the human decision IS the exception); the dial cannot re-point it. Remove the line.`,
            { sourcePath, field: "workflow.exception_routing.classes.human_gate_trip" },
          );
        }
        if (k !== "unmapped_failed" && k !== "stuck_overdue") {
          throw new WorkflowSpecError(
            "spec_unknown_key",
            `workflow spec at ${sourcePath}: workflow.exception_routing.classes.${k} is not a known exception class. Allowed: unmapped_failed, stuck_overdue.`,
            { sourcePath, field: `workflow.exception_routing.classes.${k}` },
          );
        }
        if (!validPosition(v)) {
          throw new WorkflowSpecError(
            "spec_field_invalid",
            `workflow spec at ${sourcePath}: workflow.exception_routing.classes.${k} must be "orchestrator" or "human_only" (got ${JSON.stringify(v)}).`,
            { sourcePath, field: `workflow.exception_routing.classes.${k}`, value: v },
          );
        }
      }
    }
  }
  rejectUnknownKeys(wf["target"], WORKFLOW_TARGET_KEYS, "workflow.target", sourcePath);
  rejectUnknownKeys(wf["entry"], WORKFLOW_ENTRY_KEYS, "workflow.entry", sourcePath);
  rejectUnknownKeys(
    wf["invariants"],
    WORKFLOW_INVARIANTS_KEYS,
    "workflow.invariants",
    sourcePath,
  );
  rejectUnknownKeys(wf["closure"], WORKFLOW_CLOSURE_KEYS, "workflow.closure", sourcePath);
  rejectUnknownKeys(
    wf["loop_guards"],
    WORKFLOW_LOOP_GUARDS_KEYS,
    "workflow.loop_guards",
    sourcePath,
  );
  for (const [roleName, role] of Object.entries(
    wf["roles"] as Record<string, unknown>,
  )) {
    rejectUnknownKeys(role, WORKFLOW_ROLE_KEYS, `workflow.roles.${roleName}`, sourcePath);
  }
  if (wf["context_refs"] !== undefined && (!Array.isArray(wf["context_refs"]) || wf["context_refs"].some((ref) => typeof ref !== "string" || !ref.trim()))) {
    throw new WorkflowSpecError("spec_field_invalid", `workflow spec at ${sourcePath}: context_refs must be non-empty string addresses.`);
  }
  (wf["steps"] as unknown[]).forEach((step, idx) => {
    if (step && typeof step === "object" && !Array.isArray(step)) {
      const s = step as Record<string, unknown>;
      if (
        s["re_present_after_seconds"] !== undefined &&
        (!Number.isInteger(s["re_present_after_seconds"]) || (s["re_present_after_seconds"] as number) <= 0)
      ) {
        throw new WorkflowSpecError(
          "spec_field_invalid",
          `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].re_present_after_seconds must be a positive integer (got ${JSON.stringify(s["re_present_after_seconds"])}). It is the one-shot delay before an intentionally waiting packet is shown to its owner again.`,
          { sourcePath, path: `workflow.steps[${String(idx)}].re_present_after_seconds` },
        );
      }
      if (s["re_present_max_seconds"] !== undefined && (
        !Number.isInteger(s["re_present_max_seconds"]) ||
        s["re_present_after_seconds"] === undefined ||
        (s["re_present_max_seconds"] as number) < (s["re_present_after_seconds"] as number)
      )) {
        throw new WorkflowSpecError("spec_field_invalid", `workflow spec at ${sourcePath}: re_present_max_seconds requires re_present_after_seconds and must be an integer at least as large as that initial delay.`);
      }
      // OPR.0.4.6.WF2 FR-5: the legacy `gates: [...]` string list is
      // REMOVED at parse — checked BEFORE the unknown-key sweep so the
      // author gets the specific migration recipe, not a generic
      // rejection. Safe for pinned in-flight instances by FR-6
      // versioning honesty (they complete un-failed; re-validation of
      // the FILE teaches the new shape).
      if (s["gates"] !== undefined) {
        throw new WorkflowSpecError(
          "spec_gates_removed",
          `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].gates is removed in 0.4.6. The string list could not carry a target/summary/evidence without becoming a magic-string mini-grammar, and it was never enforced. Declare the structured step-level gate instead:\n  gate:\n    target: <human seat session or declared role name>\n    summary: <plain-language ask>          # required for a human target\n    evidence_ref: <durable artifact path>  # required for a human target`,
          { sourcePath, path: `workflow.steps[${String(idx)}].gates` },
        );
      }
      // OPR.0.4.6.WF2 FR-4: `next_hop.mode: prefer` is REMOVED — it
      // never had distinct behavior (identical to omitting mode), the
      // inert third state dies. Specific migration error before the
      // shape checks below.
      const nh = s["next_hop"] as Record<string, unknown> | undefined;
      if (nh && typeof nh === "object" && !Array.isArray(nh) && nh["mode"] === "prefer") {
        throw new WorkflowSpecError(
          "spec_prefer_mode_removed",
          `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].next_hop.mode "prefer" is removed in 0.4.6. It never had distinct behavior — routing treated it identically to omitting mode. Delete the mode line (same routing), or use "require" (route ONLY via suggested_roles; no declaration-order fallback) / "forbid" (terminal step).`,
          { sourcePath, path: `workflow.steps[${String(idx)}].next_hop.mode` },
        );
      }
    }
    rejectUnknownKeys(step, WORKFLOW_STEP_KEYS, `workflow.steps[${String(idx)}]`, sourcePath);
    if (step && typeof step === "object" && !Array.isArray(step)) {
      const s = step as Record<string, unknown>;
      rejectUnknownKeys(
        s["next_hop"],
        WORKFLOW_NEXT_HOP_KEYS,
        `workflow.steps[${String(idx)}].next_hop`,
        sourcePath,
      );
      // OPR.0.4.6.WF2 FR-1: branch-key shape at the raw seam — keys of
      // next_hop.on are the closed exit enum ONLY (BR-1); values are
      // non-empty step-id strings (target EXISTENCE is the validator's
      // graph check).
      const nh = s["next_hop"] as Record<string, unknown> | undefined;
      const on = nh?.["on"];
      if (on !== undefined) {
        if (!on || typeof on !== "object" || Array.isArray(on)) {
          throw new WorkflowSpecError(
            "spec_field_invalid",
            `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].next_hop.on must be a mapping of recorded exit → step id (got ${JSON.stringify(on)}).`,
            { sourcePath, path: `workflow.steps[${String(idx)}].next_hop.on` },
          );
        }
        for (const [exitKey, target] of Object.entries(on as Record<string, unknown>)) {
          if (!(WORKFLOW_EXIT_KINDS as readonly string[]).includes(exitKey)) {
            throw new WorkflowSpecError(
              "spec_branch_key_invalid",
              `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].next_hop.on key "${exitKey}" is not a recorded exit. Branch keys are the closed exit enum ONLY: [${WORKFLOW_EXIT_KINDS.join(", ")}] — branching on anything else (free text, identity, evidence JSON) is deliberately unsupported (branch purity).`,
              { sourcePath, path: `workflow.steps[${String(idx)}].next_hop.on.${exitKey}`, allowed: [...WORKFLOW_EXIT_KINDS] },
            );
          }
          if (typeof target !== "string" || target.length === 0) {
            throw new WorkflowSpecError(
              "spec_field_invalid",
              `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].next_hop.on.${exitKey} must be a step id string (got ${JSON.stringify(target)}).`,
              { sourcePath, path: `workflow.steps[${String(idx)}].next_hop.on.${exitKey}` },
            );
          }
        }
      }
      // OPR.0.4.6.WF2 FR-2: harness value space at the raw seam —
      // agent harnesses only; `terminal` gets the specific teaching
      // error (it is a real runtime value but not a pinnable one).
      if (s["harness"] !== undefined) {
        if (
          typeof s["harness"] !== "string" ||
          !(WORKFLOW_AGENT_HARNESSES as readonly string[]).includes(s["harness"])
        ) {
          throw new WorkflowSpecError(
            "spec_harness_invalid",
            `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].harness must be one of the AGENT harnesses [${WORKFLOW_AGENT_HARNESSES.join(", ")}] (got ${JSON.stringify(s["harness"])}).${s["harness"] === "terminal" ? " A terminal node is not an agent harness — a workflow step cannot be pinned to it." : ""} Pi Agent joins the value space in 0.4.7 when its adapter lands.`,
            { sourcePath, path: `workflow.steps[${String(idx)}].harness`, allowed: [...WORKFLOW_AGENT_HARNESSES] },
          );
        }
      }
      // OPR.0.4.6.WF2 FR-3: host pin shape — non-empty string. Registry
      // membership is the validator's check (it sees the registry);
      // the parser only pins the shape.
      if (s["host"] !== undefined && (typeof s["host"] !== "string" || s["host"].length === 0)) {
        throw new WorkflowSpecError(
          "spec_field_invalid",
          `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].host must be "local" or a registered host id string (got ${JSON.stringify(s["host"])}).`,
          { sourcePath, path: `workflow.steps[${String(idx)}].host` },
        );
      }
      // OPR.0.4.6.WF2 FR-5: gate object shape — closed keyset, singular,
      // target required. Target-kind resolution (human seat vs declared
      // role) is the validator's semantic check.
      if (s["gate"] !== undefined) {
        if (!s["gate"] || typeof s["gate"] !== "object" || Array.isArray(s["gate"])) {
          throw new WorkflowSpecError(
            "spec_field_invalid",
            `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].gate must be a mapping with a target (and summary/evidence_ref for human targets). The legacy gates: [...] string list is removed.`,
            { sourcePath, path: `workflow.steps[${String(idx)}].gate` },
          );
        }
        rejectUnknownKeys(s["gate"], WORKFLOW_GATE_KEYS, `workflow.steps[${String(idx)}].gate`, sourcePath);
        const g = s["gate"] as Record<string, unknown>;
        if (typeof g["target"] !== "string" || g["target"].length === 0) {
          throw new WorkflowSpecError(
            "spec_field_missing",
            `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].gate.target is required — a human seat session or a declared role name.`,
            { sourcePath, field: `workflow.steps[${String(idx)}].gate.target` },
          );
        }
        for (const optional of ["summary", "evidence_ref"] as const) {
          if (g[optional] !== undefined && (typeof g[optional] !== "string" || g[optional].length === 0)) {
            throw new WorkflowSpecError(
              "spec_field_invalid",
              `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].gate.${optional} must be a non-empty string when present (got ${JSON.stringify(g[optional])}).`,
              { sourcePath, path: `workflow.steps[${String(idx)}].gate.${optional}` },
            );
          }
        }
      }
      if (s["depends_on"] !== undefined) {
        if (!Array.isArray(s["depends_on"]) || s["depends_on"].some((value) => typeof value !== "string" || value.length === 0)) {
          throw new WorkflowSpecError(
            "spec_field_invalid",
            `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].depends_on must be a list of non-empty step ids.`,
            { sourcePath, path: `workflow.steps[${String(idx)}].depends_on`, value: s["depends_on"] },
          );
        }
        if (new Set(s["depends_on"]).size !== s["depends_on"].length) {
          throw new WorkflowSpecError(
            "spec_field_invalid",
            `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].depends_on contains a duplicate prerequisite.`,
            { sourcePath, path: `workflow.steps[${String(idx)}].depends_on`, value: s["depends_on"] },
          );
        }
      }
      if (s["acceptance"] !== undefined) {
        if (!s["acceptance"] || typeof s["acceptance"] !== "object" || Array.isArray(s["acceptance"])) {
          throw new WorkflowSpecError(
            "spec_field_invalid",
            `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].acceptance must be a mapping with candidate, verdicts, and evidence_ref.`,
            { sourcePath, path: `workflow.steps[${String(idx)}].acceptance` },
          );
        }
        rejectUnknownKeys(s["acceptance"], WORKFLOW_ACCEPTANCE_KEYS, `workflow.steps[${String(idx)}].acceptance`, sourcePath);
        const acceptance = s["acceptance"] as Record<string, unknown>;
        if (typeof acceptance["candidate"] !== "string" || acceptance["candidate"].length === 0) {
          throw new WorkflowSpecError("spec_field_missing", `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].acceptance.candidate is required.`, { sourcePath, field: `workflow.steps[${String(idx)}].acceptance.candidate` });
        }
        if (!Array.isArray(acceptance["verdicts"]) || acceptance["verdicts"].length === 0 || acceptance["verdicts"].some((value) => typeof value !== "string" || value.length === 0)) {
          throw new WorkflowSpecError("spec_field_invalid", `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].acceptance.verdicts must be a non-empty list of verdict strings.`, { sourcePath, field: `workflow.steps[${String(idx)}].acceptance.verdicts` });
        }
        if (typeof acceptance["evidence_ref"] !== "string" || acceptance["evidence_ref"].length === 0) {
          throw new WorkflowSpecError("spec_field_missing", `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].acceptance.evidence_ref is required.`, { sourcePath, field: `workflow.steps[${String(idx)}].acceptance.evidence_ref` });
        }
      }
      // EDG Phase 3 (workspaces-q0ygw.3.2): executor + guarded_exec closed grammar & single-owner self-guard validation.
      const executorRaw = s["executor"];
      if (executorRaw !== undefined) {
        if (typeof executorRaw !== "string" || !(WORKFLOW_STEP_EXECUTORS as readonly string[]).includes(executorRaw)) {
          throw new WorkflowSpecError(
            "spec_field_invalid",
            `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].executor must be one of [${WORKFLOW_STEP_EXECUTORS.join(", ")}] (got ${JSON.stringify(executorRaw)}).`,
            { sourcePath, path: `workflow.steps[${String(idx)}].executor`, allowed: [...WORKFLOW_STEP_EXECUTORS] },
          );
        }
      }
      const isGuardedExec = executorRaw === "guarded_exec";
      if (!isGuardedExec && s["guarded_exec"] !== undefined) {
        throw new WorkflowSpecError(
          "spec_field_invalid",
          `workflow spec at ${sourcePath}: workflow.steps[${String(idx)}].guarded_exec is allowed only when executor is "guarded_exec".`,
          { sourcePath, path: `workflow.steps[${String(idx)}].guarded_exec` },
        );
      }
      if (isGuardedExec) {
        const geRaw = s["guarded_exec"];
        const gePath = `workflow.steps[${String(idx)}].guarded_exec`;
        if (!geRaw || typeof geRaw !== "object" || Array.isArray(geRaw)) {
          throw new WorkflowSpecError(
            "spec_field_missing",
            `workflow spec at ${sourcePath}: ${gePath} mapping is required when executor is "guarded_exec".`,
            { sourcePath, path: gePath },
          );
        }
        rejectUnknownKeys(geRaw, WORKFLOW_GUARDED_EXEC_KEYS, gePath, sourcePath);
        const ge = geRaw as Record<string, unknown>;
        const argvRaw = ge["argv"];
        if (
          !Array.isArray(argvRaw) ||
          argvRaw.length === 0 ||
          argvRaw.some((word) => typeof word !== "string" || word.length === 0 || word.includes("\0"))
        ) {
          throw new WorkflowSpecError(
            "spec_field_invalid",
            `workflow spec at ${sourcePath}: ${gePath}.argv must be a non-empty array of non-empty NUL-free strings.`,
            { sourcePath, path: `${gePath}.argv` },
          );
        }
        const timeoutRaw = ge["timeout_ms"];
        if (timeoutRaw !== undefined) {
          if (
            typeof timeoutRaw !== "number" ||
            !Number.isSafeInteger(timeoutRaw) ||
            timeoutRaw < GUARDED_EXEC_LIMITS.minTimeoutMs ||
            timeoutRaw > GUARDED_EXEC_LIMITS.maxTimeoutMs
          ) {
            throw new WorkflowSpecError(
              "spec_field_invalid",
              `workflow spec at ${sourcePath}: ${gePath}.timeout_ms must be an integer within ${String(GUARDED_EXEC_LIMITS.minTimeoutMs)}..${String(GUARDED_EXEC_LIMITS.maxTimeoutMs)} (it is refused, never clamped; got ${JSON.stringify(timeoutRaw)}).`,
              { sourcePath, path: `${gePath}.timeout_ms` },
            );
          }
        }
        const defaultExitRaw = ge["default_exit"];
        if (
          typeof defaultExitRaw !== "string" ||
          !(WORKFLOW_GUARDED_EXEC_DEFAULT_EXITS as readonly string[]).includes(defaultExitRaw)
        ) {
          throw new WorkflowSpecError(
            "spec_field_invalid",
            `workflow spec at ${sourcePath}: ${gePath}.default_exit must be one of [${WORKFLOW_GUARDED_EXEC_DEFAULT_EXITS.join(", ")}] (got ${JSON.stringify(defaultExitRaw)}).`,
            { sourcePath, path: `${gePath}.default_exit` },
          );
        }
        const fallbackRoleRaw = ge["fallback_role"];
        if (fallbackRoleRaw !== undefined && (typeof fallbackRoleRaw !== "string" || fallbackRoleRaw.length === 0 || fallbackRoleRaw.includes("\0"))) {
          throw new WorkflowSpecError(
            "spec_field_invalid",
            `workflow spec at ${sourcePath}: ${gePath}.fallback_role must be a non-empty string when present.`,
            { sourcePath, path: `${gePath}.fallback_role` },
          );
        }
        const outcomesRaw = ge["outcomes"];
        if (!Array.isArray(outcomesRaw) || outcomesRaw.length === 0) {
          throw new WorkflowSpecError(
            "spec_field_invalid",
            `workflow spec at ${sourcePath}: ${gePath}.outcomes must be a non-empty list of guarded outcome mappings.`,
            { sourcePath, path: `${gePath}.outcomes` },
          );
        }
        const parsedOutcomes: WorkflowGuardedExecOutcome[] = outcomesRaw.map((outcomeRaw, oIdx) => {
          const oPath = `${gePath}.outcomes[${String(oIdx)}]`;
          if (!outcomeRaw || typeof outcomeRaw !== "object" || Array.isArray(outcomeRaw)) {
            throw new WorkflowSpecError("spec_field_invalid", `workflow spec at ${sourcePath}: ${oPath} must be a mapping.`, { sourcePath, path: oPath });
          }
          rejectUnknownKeys(outcomeRaw, WORKFLOW_GUARDED_EXEC_OUTCOME_KEYS, oPath, sourcePath);
          const o = outcomeRaw as Record<string, unknown>;
          const guardCheck = validateGuardedExecGuard(o["guard"]);
          if (!guardCheck.ok) {
            const detail = guardCheck.refusals.map((ref) => `${ref.at}: ${ref.message}`).join("; ");
            throw new WorkflowSpecError(
              "spec_guarded_exec_guard_invalid",
              `workflow spec at ${sourcePath}: ${oPath}.guard is invalid: ${detail}`,
              { sourcePath, path: `${oPath}.guard`, refusals: guardCheck.refusals },
            );
          }
          const exitRaw = o["exit"];
          if (typeof exitRaw !== "string" || !(WORKFLOW_EXIT_KINDS as readonly string[]).includes(exitRaw)) {
            throw new WorkflowSpecError(
              "spec_field_invalid",
              `workflow spec at ${sourcePath}: ${oPath}.exit must be one of [${WORKFLOW_EXIT_KINDS.join(", ")}] (got ${JSON.stringify(exitRaw)}).`,
              { sourcePath, path: `${oPath}.exit` },
            );
          }
          const summaryRaw = o["summary"];
          if (typeof summaryRaw !== "string" || summaryRaw.length === 0 || summaryRaw.includes("\0")) {
            throw new WorkflowSpecError(
              "spec_field_invalid",
              `workflow spec at ${sourcePath}: ${oPath}.summary must be a non-empty NUL-free string.`,
              { sourcePath, path: `${oPath}.summary` },
            );
          }
          return {
            guard: guardCheck.guard,
            exit: exitRaw as WorkflowGuardedExecOutcome["exit"],
            summary: summaryRaw,
          };
        });
        const normalizedGuardedExec: WorkflowGuardedExecSpec = {
          argv: [...(argvRaw as string[])],
          ...(typeof timeoutRaw === "number" ? { timeout_ms: timeoutRaw } : {}),
          outcomes: parsedOutcomes,
          default_exit: defaultExitRaw as WorkflowGuardedExecSpec["default_exit"],
          ...(typeof fallbackRoleRaw === "string" ? { fallback_role: fallbackRoleRaw } : {}),
        };
        s["guarded_exec"] = normalizedGuardedExec;
      }
    }
  });

  return {
    id: wf["id"],
    version: typeof wf["version"] === "string"
      ? wf["version"]
      : typeof wf["version"] === "number" || typeof wf["version"] === "boolean"
        ? String(wf["version"])
        : JSON.stringify(wf["version"]),
    objective: typeof wf["objective"] === "string" ? wf["objective"] : undefined,
    context_refs: wf["context_refs"] as string[] | undefined,
    target: wf["target"] as WorkflowSpec["target"],
    entry: wf["entry"] as WorkflowSpec["entry"],
    roles: wf["roles"] as WorkflowSpec["roles"],
    steps: wf["steps"] as WorkflowSpec["steps"],
    invariants: wf["invariants"] as WorkflowSpec["invariants"],
    closure: wf["closure"] as WorkflowSpec["closure"],
    loop_guards: wf["loop_guards"] as WorkflowSpec["loop_guards"],
    // OPR.0.4.6.WF5 FR-2: validated above — and COPIED here (the exact
    // WF-1 migration-050 lesson: a validated key dropped at assembly is
    // silently inert; the VM caught this one at first execution).
    exception_routing: wf["exception_routing"] as WorkflowSpec["exception_routing"],
    coordination_terminal_turn_rule:
      typeof wf["coordination_terminal_turn_rule"] === "string"
        ? wf["coordination_terminal_turn_rule"]
        : undefined,
  };
}

export interface WorkflowSpecFiles {
  exists(filePath: string): boolean;
  readText(filePath: string): string;
}

export class WorkflowSpecCache {
  private readonly specs: WorkflowSpecs;
  private readonly files: WorkflowSpecFiles;
  private readonly now: () => Date;
  constructor(
    specs: WorkflowSpecs,
    files: WorkflowSpecFiles,
    now: () => Date = () => new Date(),
  ) {
    this.specs = specs;
    this.files = files;
    this.now = now;
  }

  /**
   * Read a workflow spec from disk through the cache. Returns the
   * cached row (re-caching if source_hash differs OR if the spec was
   * not previously cached).
   */
  readThrough(sourcePath: string): WorkflowSpecRow {
    if (!this.files.exists(sourcePath)) {
      throw new WorkflowSpecError(
        "spec_file_missing",
        `workflow spec file not found at ${sourcePath}`,
        { sourcePath },
      );
    }
    const raw = this.files.readText(sourcePath);
    const sourceHash = createHash("sha256").update(raw).digest("hex");
    const spec = parseWorkflowSpec(raw, sourcePath);
    const named = this.specs.findByNameVersion(spec.id, spec.version);
    // Diagnostic names are filename fallbacks, not parsed workflow identities.
    // Recover the owning source row in place once that file parses again.
    // An error row that still holds a stored spec was a cached version blanked by an earlier
    // diagnostic writer: it is the only copy of that version, so it is never reused or removed
    // here (#503). Only rows with no stored spec are diagnostic-only.
    const diagnostic = !named ? this.specs.findDiagnosticOnlyBySourcePath(sourcePath) : undefined;
    const existing = named ?? diagnostic;
    // A file moved away from a path that no longer exists keeps its cached row: record the new
    // path, so the scanner's removal pass does not delete the current version (#511). A retained
    // row whose file is back is made valid again.
    const moved = existing !== undefined && existing.sourcePath !== sourcePath && !this.files.exists(existing.sourcePath);
    // A successful parse supersedes this file's diagnostic-only rows (#503). A versioned row may
    // still back running work and is never touched here.
    const cleared = this.specs.clearDiagnosticOnly(sourcePath, existing?.specId ?? "");
    if (existing && existing.status !== "error" && existing.status !== RETAINED_STATUS && !moved && existing.sourceHash === sourceHash) {
      // A repair back to the cached bytes records this scan, so the next scan skips the file.
      let repaired = existing;
      if (cleared > 0) {
        const repairedAt = instantOf(this.now());
        this.specs.recordRepair(existing.specId, repairedAt);
        repaired = { ...existing, cachedAt: repairedAt };
      }
      // readThrough is file-authoritative: return the freshly parsed
      // file spec so validation sees non-column metadata such as
      // workflow.entry and workflow.invariants.
      // OPR.0.4.6.WF1: self-heal legacy rows — backfill spec_json so
      // PROJECTION-time consumers (getByNameVersion) also see the full
      // spec (loop_guards/invariants/closure/entry were dropped by the
      // column-only reconstruction before migration 050).
      if (!existing.specJson) this.specs.backfillSpecJson(existing.specId, JSON.stringify(spec));
      return { ...rowToWorkflowSpec(repaired, spec), parsedContent: raw };
    }
    const write = specWrite(spec, sourcePath, sourceHash, instantOf(this.now()));
    if (existing) {
      // Update in place (same name+version, content changed).
      this.specs.replace(existing.specId, write);
      return { ...rowToWorkflowSpec({ ...existing, ...stored(existing.specId, write) }, spec), parsedContent: raw };
    }
    const specId = ulid();
    this.specs.add(specId, write);
    return { ...rowToWorkflowSpec(stored(specId, write), spec), parsedContent: raw };
  }

  /** Pure preparation for an atomic commit port (e.g. WorkflowInstances.commitLifecycleRevision): mints the spec id and write record without touching the store. */
  prepareGenerated(spec: WorkflowSpec, sourcePath: string, sourceHash: string): { specId: string; write: WorkflowSpecWrite } {
    return {
      specId: ulid(),
      write: specWrite(spec, sourcePath, sourceHash, instantOf(this.now())),
    };
  }

  /**
   * Cache a deterministic generated spec without manufacturing an authored
   * workflow file.  Lifecycle compilation is read-only; this method is called
   * only by the later instantiate boundary, where the runtime needs the normal
   * spec-cache row for projection and restart recovery.
   */
  putGenerated(spec: WorkflowSpec, sourcePath: string, sourceHash: string): WorkflowSpecRow {
    const existing = this.specs.findByNameVersion(spec.id, spec.version);
    if (existing) {
      if (existing.sourceHash !== sourceHash) {
        throw new WorkflowSpecError(
          "generated_spec_identity_collision",
          `generated workflow ${spec.id}@${spec.version} already names different source bytes`,
          { sourcePath, sourceHash, cachedSourcePath: existing.sourcePath, cachedSourceHash: existing.sourceHash },
        );
      }
      return rowToWorkflowSpec(existing, spec);
    }
    const write = specWrite(spec, sourcePath, sourceHash, instantOf(this.now()));
    const specId = ulid();
    this.specs.add(specId, write);
    return rowToWorkflowSpec(stored(specId, write), spec);
  }

  /** The full spec text stored for this name and version (migration 050), or null when no row is cached, the store has no spec library, or the row is a legacy one without it. A reader that
   *  only displays the spec (the execution view) takes the text and reads it itself: a damaged one reads as empty there, where getByNameVersion refuses it. */
  storedSpecJson(name: string, version: string): string | null {
    return this.specs.findByNameVersionIfStored(name, version)?.specJson ?? null;
  }

  getByNameVersion(name: string, version: string): WorkflowSpecRow | null {
    const row = this.specs.findByNameVersion(name, version);
    return row ? rowToWorkflowSpec(row) : null;
  }

  /** getByNameVersion for a reader that only displays the spec (the slice detail): a store with no spec library answers null, a library that cannot be read throws. */
  getByNameVersionIfStored(name: string, version: string): WorkflowSpecRow | null {
    const row = this.specs.findByNameVersionIfStored(name, version);
    return row ? rowToWorkflowSpec(row) : null;
  }

  /**
   * OPR.0.3.3.04.1: resolve a passed identifier to a cached spec's STORED
   * (already-resolved) sourcePath by NAME / cache-key. Returns the source_path
   * of the named valid spec (latest version when several exist), or null when no
   * cached spec carries that name.
   *
   * Used so `workflow instantiate <discovered-name>` works for a fresh operator
   * without a hidden file path: the seeded built-ins are cached by name with the
   * sourcePath the starter-spec-loader already resolved at seed time (e.g.
   * `dist/builtins/workflow-specs/...` in a shipped install). Resolution returns
   * that STORED path verbatim - it does NOT re-derive a path from source-tree
   * assumptions, so it stays production-layout safe (cf. the slice-16
   * source-tree-vs-dist lesson). The `version != ''` guard excludes slice-11
   * diagnostic rows (keyed by file basename with an empty version); valid specs
   * always carry a version (parseWorkflowSpec requires workflow.version). We
   * filter on `version` rather than the slice-11 `status` column so resolution
   * does not depend on a later migration being present.
   */
  resolveSourcePathByName(name: string): string | null {
    return this.specs.resolveSourcePathByName(name);
  }

  /**
   * Lists every cached spec, ordered by name then version. Used by the
   * `GET /api/workflow/specs` endpoint. Cheap —
   * the workflow_specs table is bounded by the number of operator-
   * authored + built-in starter specs (single-host MVP).
   */
  listAll(): WorkflowSpecRow[] {
    // OF-117: the listing serves a spec with a damaged saved column flagged `unreadable`; the by-name and by-id reads a
    // projection runs against refuse (UnreadableRowError), so a run never proceeds on a spec whose guards are unknown.
    return this.specs.listDiscoverable().map((row) => rowToWorkflowSpec(row, undefined, "mark"));
  }

  /**
   * Slice 11 (workflow-spec-folder-discovery) — diagnostic row writer.
   * Used by scanWorkflowSpecFolder when YAML parse / validation fails
   * so the Library UI can render an error row at the same path the
   * user dropped a malformed workflow YAML into. The row's name field
   * falls back to the source file basename so the Library has a
   * stable label even when the YAML couldn't be parsed.
   *
   * One diagnostic row per source_path: writeDiagnostic updates the
   * path's existing diagnostic row (status 'error') or inserts one. It
   * never rewrites a cached valid version, because a running workflow
   * may still read that version by name and version (#503). A passing
   * readThrough removes the path's diagnostic rows, or turns the only
   * row of a never-valid file into the valid row.
   */
  writeDiagnostic(opts: {
    sourcePath: string;
    sourceHash: string;
    errorMessage: string;
  }): void {
    this.specs.recordDiagnostic({ ...opts, cachedAt: instantOf(this.now()) });
  }

  /**
   * #511 — an unfinished workflow instance (active, waiting, or failed and still resumable) reads
   * its pinned spec by name and version. Such a version outlives its source file until that work
   * ends. 43k2.4.1: instances that cannot be read make the pin `unknown`, never `free`.
   */
  pinOf(name: string, version: string): SpecVersionPin {
    return pinOfSpecVersion(this.specs.instanceStatusesOf(name, version));
  }

  /**
   * #511 — the workflow name and version a cached row stands for. A row that a previous
   * diagnostic writer blanked (status error, no version) still carries them in its stored spec.
   * `null` = the row carries no stored identity (nothing to look up); `"unreadable"` = its stored spec is damaged.
   */
  storedIdentity(specId: string): { name: string; version: string } | null | "unreadable" {
    const row = this.specs.findById(specId);
    if (!row) return null;
    return storedSpecIdentity(row);
  }

  /** #511 — keep a pinned version whose file is gone: readable by name and version, hidden from discovery. */
  retain(specId: string): void {
    this.specs.retain(specId);
  }

  removeBySpecId(specId: string): number {
    return this.specs.removeBySpecId(specId);
  }

  removeBySourcePath(sourcePath: string): number {
    return this.specs.removeBySourcePath(sourcePath);
  }

  /**
   * OPR.0.3.2.22 Bug 4 — prune cached rows whose source_path lives in
   * noise directories that the post-Bug-4 walkYamlFiles SKIP_DIRS
   * guard now refuses to scan. Without this prune, rows that were
   * inserted before the SKIP_DIRS guard landed would survive forever
   * (the scanner cleanup at spec-library-workflow-scanner.ts only
   * fires for paths starting with the workspace `workflows/` folder
   * prefix). Called once at startup. Returns the number of rows
   * removed.
   *
   * installRoot guard (Bug 4 follow-up): when supplied, rows whose
   * source_path starts with the install root are PRESERVED even if
   * they match a noise pattern. This is the load-bearing safety for
   * shipped built-in workflow specs that live at
   * `<pkg>/dist/builtins/workflow-specs/` in production npm-published
   * daemons — without this guard the unscoped DELETE would nuke
   * every shipped built-in on every boot. Pass
   * `getOpenRigInstallRoot()` from cwd-resolution at the call site.
   * When omitted, no install-root preservation is applied (test-only
   * convenience for tests that operate fully outside any install).
   */
  pruneNoiseDirRows(installRoot?: string): number {
    return this.specs.pruneNoiseDirRows(installRoot, (row) =>
      isWorkflowSpecPrunable(row, (name, version) => this.specs.instanceStatusesOf(name, version)),
    );
  }

  getByIdOrThrow(specId: string): WorkflowSpecRow {
    const row = this.specs.findById(specId);
    if (!row) {
      throw new WorkflowSpecError(
        "spec_not_found",
        `workflow spec ${specId} not found in cache`,
        { specId },
      );
    }
    return rowToWorkflowSpec(row);
  }
}

/** What the cache writes for one parsed spec: the columns a row keeps, plus the full spec. */
function specWrite(spec: WorkflowSpec, sourcePath: string, sourceHash: string, cachedAt: WorkflowSpecWrite["cachedAt"]): WorkflowSpecWrite {
  return {
    name: spec.id,
    version: spec.version,
    purpose: spec.objective ?? null,
    targetRig: spec.target?.rig ?? null,
    rolesJson: JSON.stringify(spec.roles),
    stepsJson: JSON.stringify(spec.steps),
    coordinationTerminalTurnRule: spec.coordination_terminal_turn_rule ?? "hot_potato",
    sourcePath,
    sourceHash,
    cachedAt,
    specJson: JSON.stringify(spec),
  };
}

/** The row a write leaves in the store, as the cache serves it back (without the optional columns a legacy store may lack). */
function stored(specId: string, write: WorkflowSpecWrite): StoredWorkflowSpec {
  return {
    specId,
    name: write.name,
    version: write.version,
    purpose: write.purpose,
    targetRig: write.targetRig,
    rolesJson: write.rolesJson,
    stepsJson: write.stepsJson,
    coordinationTerminalTurnRule: write.coordinationTerminalTurnRule,
    sourcePath: write.sourcePath,
    sourceHash: write.sourceHash,
    cachedAt: write.cachedAt,
    cachedAtText: write.cachedAt,
  };
}

const warnedLegacyRehydrations: Set<string> = new Set();

/** Exported for the named honest-degrade test only. */
export function resetLegacyRehydrationWarnings(): void {
  warnedLegacyRehydrations.clear();
}

function warnLegacyRehydrationOnce(name: string, version: string): void {
  const key = `${name}@${version}`;
  if (warnedLegacyRehydrations.has(key)) return;
  warnedLegacyRehydrations.add(key);
  console.warn(
    `workflow spec ${key} rehydrated WITHOUT full fidelity (pre-050 cache row: loop_guards/invariants/closure/entry unavailable at projection). Re-validate the spec file (${setOff("rig workflow validate <path>")}) to heal the cache row.`,
  );
}

function isPlainWorkflowObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeStringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    out.push(item);
  }
  return out;
}

function storedGuardToAuthored(raw: unknown): unknown {
  if (!isPlainWorkflowObject(raw)) return raw;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (key === "step" && !("node" in raw)) {
      out["node"] = val;
    } else if (key === "maxBytes" && !("max_bytes" in raw)) {
      out["max_bytes"] = val;
    } else if (key === "guards" && Array.isArray(val)) {
      out["guards"] = val.map(storedGuardToAuthored);
    } else if (key === "guard") {
      out["guard"] = storedGuardToAuthored(val);
    } else {
      out[key] = val;
    }
  }
  return out;
}

function storedStepsToAuthored(steps: unknown): unknown {
  if (!Array.isArray(steps)) return steps;
  return (steps as readonly unknown[]).map((step): unknown => {
    if (!isPlainWorkflowObject(step) || !isPlainWorkflowObject(step["guarded_exec"])) return step;
    const ge = step["guarded_exec"];
    const outcomes = ge["outcomes"];
    if (!Array.isArray(outcomes)) return step;
    return {
      ...step,
      guarded_exec: {
        ...ge,
        outcomes: (outcomes as readonly unknown[]).map((outcome): unknown => (
          isPlainWorkflowObject(outcome) && "guard" in outcome
            ? { ...outcome, guard: storedGuardToAuthored(outcome["guard"]) }
            : outcome
        )),
      },
    };
  });
}

function decodeStoredWorkflowSpec(value: unknown, sourcePath: string): WorkflowSpec | null {
  if (!isPlainWorkflowObject(value)) return null;
  const authored = "steps" in value ? { ...value, steps: storedStepsToAuthored(value["steps"]) } : value;
  try {
    return parseWorkflowSpec(JSON.stringify({ workflow: authored }), sourcePath);
  } catch {
    return null;
  }
}

function decodeStoredWorkflowRoles(value: unknown): WorkflowSpec["roles"] | null {
  if (!isPlainWorkflowObject(value)) return null;
  const roles: Record<string, WorkflowRoleSpec> = {};
  for (const [roleName, rawRole] of Object.entries(value)) {
    if (!isPlainWorkflowObject(rawRole)) return null;
    const role: WorkflowRoleSpec = {};
    if (rawRole["skill_refs"] !== undefined) {
      const refs = decodeStringList(rawRole["skill_refs"]);
      if (refs === null) return null;
      role.skill_refs = refs;
    }
    if (rawRole["preferred_targets"] !== undefined) {
      const targets = decodeStringList(rawRole["preferred_targets"]);
      if (targets === null) return null;
      role.preferred_targets = targets;
    }
    roles[roleName] = role;
  }
  return roles;
}

function decodeStoredWorkflowSteps(value: unknown, sourcePath: string): WorkflowSpec["steps"] | null {
  if (!Array.isArray(value)) return null;
  if (value.length === 0) return [];
  try {
    return parseWorkflowSpec(JSON.stringify({ workflow: { id: "stored", version: "1", roles: {}, steps: storedStepsToAuthored(value) } }), sourcePath).steps;
  } catch {
    return null;
  }
}

function rowToWorkflowSpec(row: StoredWorkflowSpec, parsedSpec?: WorkflowSpec, damage: "refuse" | "mark" = "refuse"): WorkflowSpecRow {
  const columns = new RowColumnReader("workflow_specs", row.specId);
  // OPR.0.4.6.WF1: prefer, in order — the freshly file-parsed spec
  // (readThrough's file-authoritative override), then the STORED full
  // spec (migration 050 spec_json — what makes loop_guards/invariants/
  // closure/entry visible at PROJECTION time via getByNameVersion),
  // then the legacy column-only reconstruction (pre-050 rows; those
  // fields are honestly absent until the row self-heals on next
  // readThrough).
  const storedSpec: WorkflowSpec | undefined =
    !parsedSpec && row.specJson
      ? (columns.decoded("spec_json", row.specJson, (value) => decodeStoredWorkflowSpec(value, row.sourcePath)) ?? undefined)
      : undefined;
  const hydrated = parsedSpec ?? storedSpec;
  // OF-117: a damaged spec_json falls through to the legacy column-only reconstruction below, which has NO
  // loop_guards/invariants/closure/entry: the silent no-guards run the warning below exists to prevent. So the row is never
  // returned unflagged (the refusal below), and the damage is not reported as the ordinary legacy degrade.
  if (!hydrated && columns.unreadable.length === 0) {
    // The residual worst case (arch fold, mid-build contract): a
    // legacy pre-050 row whose source file may be gone, resolved at
    // projection time — the reconstruction below has NO
    // loop_guards/invariants/closure/entry. The degrade must be
    // VISIBLE, never a silent no-guards run. Once per spec per
    // process (bounded noise; the condition holds until healed).
    warnLegacyRehydrationOnce(row.name, row.version);
  }
  const spec: WorkflowSpec = hydrated
    ? {
        ...hydrated,
        coordination_terminal_turn_rule:
          hydrated.coordination_terminal_turn_rule ?? row.coordinationTerminalTurnRule,
      }
    : {
        id: row.name,
        version: row.version,
        objective: row.purpose ?? undefined,
        target: row.targetRig ? { rig: row.targetRig } : undefined,
        roles: columns.decoded("roles_json", row.rolesJson, decodeStoredWorkflowRoles) ?? {},
        steps: columns.decoded("steps_json", row.stepsJson, (value) => decodeStoredWorkflowSteps(value, row.sourcePath)) ?? [],
        coordination_terminal_turn_rule: row.coordinationTerminalTurnRule,
      };
  // "refuse" (every read a projection runs against) throws UnreadableRowError; "mark" (the listing) serves the row flagged.
  if (damage === "refuse") columns.refuseIfDamaged();
  return {
    ...(columns.unreadable.length > 0 ? { unreadable: columns.unreadable } : {}),
    specId: row.specId,
    name: row.name,
    version: row.version,
    purpose: row.purpose,
    targetRig: row.targetRig,
    spec,
    coordinationTerminalTurnRule: row.coordinationTerminalTurnRule,
    sourcePath: row.sourcePath,
    sourceHash: row.sourceHash,
    cachedAt: row.cachedAtText,
  };
}
