import { must } from "./must.js";
/**
 * Slice 51-02 (L2 test-system) — the scenario FORMAT + VALIDATOR.
 *
 * The verbatim-binding arch shape (ARCH-SHAPE-scenario-format-and-runner, sha256
 * fc30a736): a scenario is `{scenario, topology, env?, steps[]}`; each step is a
 * single-key object whose key is an action verb or the one assertion verb
 * `expect`. The validator is pure (operates on an already-parsed object) and
 * rejects LOUDLY with a DISTINCTLY NAMED error — never a silent no-op — so the
 * author sees exactly what is wrong.
 *
 * The three proof-item-1 rejections: unknown expect surface, unknown emit
 * behavior, and emit `usage_limit` in a stub topology (a KNOWN real-runtime-only
 * behavior — a stub cannot honestly feed the provider-usage lane, so it FAILS
 * loud rather than pretending). Plus structural fidelity and the wall-clock guard
 * (`within` is a relative poll bound, never an assertion input).
 */

/** Action verbs (arch shape). `daemon` is the A1 amendment; distinct from seat `restart`. */
export const ACTION_VERBS = [
  "up",
  "down",
  "send",
  "restart",
  "restore",
  "emit",
  "mutate",
  "policy",
  "seed_regression",
  "daemon",
  // workspaces-o9o.172: drill the scenario's TUI into one rig (its only payload is { rig: <name> }), so the TUI reads that rig's seats.
  "tui",
  // workspaces-q0ygw.3.6 (EDG P3f): additive shipped-CLI workflow and queue-continuation verbs.
  "workflow",
  "queue_handoff",
  "queue_update",
] as const;

/** A rig name the `tui` action may send: one token of the TUI's `rig <name>` drill, so no space, newline or prefix character can
 *  make it another command or a second line. */
const TUI_RIG_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** The ONE grammar line a `tui` action sends (`rig <name>`, a drill the TUI already accepts), or null when the payload is not exactly
 *  { rig: <safe name> }. The validator and the adapter both use it, so nothing else can reach the TUI. */
export function tuiActionLine(payload: unknown): string | null {
  if (!isPlainObject(payload)) return null;
  const keys = Object.keys(payload);
  if (keys.length !== 1 || keys[0] !== "rig") return null;
  const rig = payload["rig"];
  return typeof rig === "string" && TUI_RIG_NAME.test(rig) ? `rig ${rig}` : null;
}

/** The shipped-observable surface set — the ONLY surfaces `expect` may name. */
export const EXPECT_SURFACES = [
  "ps",
  "queue",
  "stream",
  "scope",
  "pane",
  "transcript",
  "tui_socket",
  // workspaces-o9o.172 (R-21): the TUI's OBSERVE verb "view", a digest of the world it renders (rigs, agents, readAt).
  "tui_view",
  "policy_provenance",
  // workspaces-q0ygw.3.6 (EDG P3f): additive workflow (`rig workflow`) and daemon EDG mirror (`/api/graphs`) surfaces.
  "workflow",
  "graphs",
] as const;

/**
 * RESERVED surfaces — named by the arch shape but NOT currently backed by a
 * shipped read verb, so the format must not promise what the product cannot
 * answer. `proof` moved here by PM lock amendment (ruling row
 * qitem-20260811092250-a80735bc): `rig proof` ships only `add`; the surface
 * re-enters EXPECT_SURFACES by un-reserving when a read verb ships.
 */
export const RESERVED_SURFACES = ["proof"] as const;

/** The stub's locked four-behavior emit repertoire (shared vocab with 51-01). */
export const EMIT_BEHAVIORS = ["compaction", "slow_output", "mid_turn_death", "restore"] as const;

/** Known-but-real-runtime-only emit behaviors: valid ONLY in a real topology. */
export const REAL_RUNTIME_ONLY_EMIT_BEHAVIORS = ["usage_limit"] as const;

/** The three `expect` match modes (exactly one per assertion). */
export const EXPECT_MATCH_MODES = ["match", "contains", "equals"] as const;

/** The daemon-lifecycle verb ops (A1). */
export const DAEMON_OPS = ["sigterm", "restart"] as const;

/** Work-graph / workflow action ops (workspaces-q0ygw.3.6, EDG P3f). */
export const WORKFLOW_ACTION_OPS = ["instantiate", "project", "validate", "route", "resume", "abort"] as const;
export const WORKFLOW_ACTION_EXITS = ["handoff", "waiting", "done", "failed"] as const;
export const WORKFLOW_EXPECT_VIEWS = ["list", "show", "trace"] as const;
export const GRAPHS_EXPECT_VIEWS = ["summary", "inspect"] as const;
export const QUEUE_EXPECT_VIEWS = ["list", "count"] as const;
const SAFE_SENTINEL_NAME = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_SCRIPT_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type ActionVerb = (typeof ACTION_VERBS)[number];
export type ExpectSurface = (typeof EXPECT_SURFACES)[number];
export type EmitBehavior = (typeof EMIT_BEHAVIORS)[number];

export type ValidationErrorCode =
  | "SCENARIO_NOT_OBJECT"
  | "SCENARIO_NAME_MISSING"
  | "TOPOLOGY_MISSING"
  | "ENV_NOT_OBJECT"
  | "STEPS_MISSING"
  | "STEP_NOT_OBJECT"
  | "STEP_NOT_SINGLE_KEY"
  | "UNKNOWN_STEP_VERB"
  | "EXPECT_NOT_OBJECT"
  | "UNKNOWN_EXPECT_SURFACE"
  | "RESERVED_EXPECT_SURFACE"
  | "STUB_SCRIPTS_NOT_A_MAP"
  | "STUB_SCRIPT_PATH_INVALID"
  | "SCOPE_MISSION_MISSING"
  | "TUI_NOT_DECLARED"
  | "ENV_TUI_NOT_BOOLEAN"
  | "EXPECT_MATCH_MODE_MISSING"
  | "EXPECT_MATCH_MODE_AMBIGUOUS"
  | "WITHIN_NOT_A_DURATION"
  | "EQUALS_PROJECTION_INVALID"
  | "EQUALS_SURFACE_UNKNOWN"
  | "EQUALS_NOT_DECLARATIVE"
  | "EQUALS_TOO_FEW_SURFACES"
  | "EMIT_NOT_OBJECT"
  | "UNKNOWN_EMIT_BEHAVIOR"
  | "USAGE_LIMIT_IN_STUB_TOPOLOGY"
  | "UNKNOWN_DAEMON_OP"
  | "UP_FAILS_INVALID"
  | "TUI_ACTION_INVALID"
  | "WORKFLOW_ACTION_INVALID"
  | "QUEUE_HANDOFF_INVALID"
  | "QUEUE_UPDATE_INVALID"
  | "EXPECT_QUERY_INVALID"
  | "GUARDED_EXEC_ENV_INVALID";

export interface ValidationError {
  code: ValidationErrorCode;
  message: string;
  /** JSON-ish path to the offending node, e.g. `steps[2].expect.surface`. */
  path: string;
}

export interface ValidatedScenario {
  scenario: string;
  topology: string;
  env?: Record<string, unknown> | undefined;
  steps: Record<string, unknown>[];
}

export type ValidationResult =
  | { ok: true; scenario: ValidatedScenario }
  | { ok: false; errors: ValidationError[] };

export interface ValidateScenarioOptions {
  /**
   * The topology's runtime kind. 51-02 v1 scenarios are stub topologies (the
   * whole test system stands up runtime:stub seats), so this defaults to "stub".
   * `usage_limit` emit is permitted ONLY when this is "real".
   */
  topologyKind?: "stub" | "real" | undefined;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A relative poll duration: bare ms integer, or an integer with ms/s/m/h. */
const DURATION_RE = /^\d+(ms|s|m|h)?$/;

/**
 * Validate a parsed scenario object against the arch shape. Collects ALL errors
 * (loud, complete) rather than stopping at the first. Pure — no I/O.
 */
export function validateScenario(
  doc: unknown,
  opts: ValidateScenarioOptions = {},
): ValidationResult {
  const topologyKind = opts.topologyKind ?? "stub";
  const errors: ValidationError[] = [];
  const push = (code: ValidationErrorCode, message: string, path: string) =>
    errors.push({ code, message, path });

  if (!isPlainObject(doc)) {
    return { ok: false, errors: [{ code: "SCENARIO_NOT_OBJECT", message: "scenario must be a YAML mapping/object", path: "" }] };
  }

  if (typeof doc["scenario"] !== "string" || doc["scenario"].length === 0) {
    push("SCENARIO_NAME_MISSING", "scenario: a non-empty name is required (it names the defect class pinned)", "scenario");
  }
  if (typeof doc["topology"] !== "string" || doc["topology"].length === 0) {
    push("TOPOLOGY_MISSING", "topology: a non-empty rig-spec path is required", "topology");
  }
  if (doc["env"] !== undefined && !isPlainObject(doc["env"])) {
    push("ENV_NOT_OBJECT", "env: must be a mapping of preconditions when present", "env");
  }

  if (isPlainObject(doc["env"])) validateEnvBlock(doc["env"], push);

  if (!Array.isArray(doc["steps"])) {
    push("STEPS_MISSING", "steps: a non-empty ordered list of step objects is required", "steps");
  } else {
    doc["steps"].forEach((step, i) => { validateStep(step, i, topologyKind, push); });
    validateEnvStepCrossRequirements(
      isPlainObject(doc["env"]) ? doc["env"] : undefined,
      doc["steps"],
      push,
    );
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    scenario: {
      scenario: doc["scenario"] as string,
      topology: doc["topology"] as string,
      env: doc["env"] as Record<string, unknown> | undefined,
      steps: doc["steps"] as Record<string, unknown>[],
    },
  };
}

/** Shape-check the delta env fields (D1 stub_scripts, D7 tui). Pure shape only —
 *  the stub_scripts KEY CONTRACT (each key resolves to exactly one runtime:stub
 *  member) needs the parsed topology and is enforced at the pipeline boundary. */
function validateEnvBlock(
  env: Record<string, unknown>,
  push: (code: ValidationErrorCode, message: string, path: string) => void,
): void {
  const scripts = env["stub_scripts"];
  if (scripts !== undefined) {
    if (!isPlainObject(scripts)) {
      push(
        "STUB_SCRIPTS_NOT_A_MAP",
        "env.stub_scripts: must be a mapping of <seat member> → <script path relative to the scenario file>",
        "env.stub_scripts",
      );
    } else {
      for (const [seat, p] of Object.entries(scripts)) {
        if (typeof p !== "string" || p.length === 0) {
          push(
            "STUB_SCRIPT_PATH_INVALID",
            `env.stub_scripts.${seat}: a non-empty script path string is required`,
            `env.stub_scripts.${seat}`,
          );
        }
      }
    }
  }
  if (env["tui"] !== undefined && typeof env["tui"] !== "boolean") {
    push("ENV_TUI_NOT_BOOLEAN", "env.tui: must be a boolean (true opts the scenario into TUI provisioning)", "env.tui");
  }
  const ge = env["guarded_exec"];
  if (ge !== undefined) {
    validateGuardedExecEnv(ge, push);
  }
}

function validateGuardedExecEnv(
  raw: unknown,
  push: (code: ValidationErrorCode, message: string, path: string) => void,
): void {
  if (!isPlainObject(raw)) {
    push("GUARDED_EXEC_ENV_INVALID", "env.guarded_exec: must be a mapping { rig, allowed_commands, specs?, scripts?, expect_sentinel? }", "env.guarded_exec");
    return;
  }
  if (!isNonEmptyString(raw["rig"])) {
    push("GUARDED_EXEC_ENV_INVALID", "env.guarded_exec.rig: required non-empty rig name", "env.guarded_exec.rig");
  }
  if (raw["specs"] !== undefined) {
    if (!Array.isArray(raw["specs"]) || raw["specs"].length === 0 || !raw["specs"].every((s) => isNonEmptyString(s))) {
      push("GUARDED_EXEC_ENV_INVALID", "env.guarded_exec.specs: must be a non-empty list of relative workflow spec paths", "env.guarded_exec.specs");
    }
  }
  if (raw["scripts"] !== undefined) {
    if (!isPlainObject(raw["scripts"])) {
      push("GUARDED_EXEC_ENV_INVALID", "env.guarded_exec.scripts: must be a mapping of <name> -> <relative script path>", "env.guarded_exec.scripts");
    } else {
      for (const [k, v] of Object.entries(raw["scripts"])) {
        if (!SAFE_SCRIPT_KEY.test(k)) {
          push("GUARDED_EXEC_ENV_INVALID", `env.guarded_exec.scripts.${k}: invalid script name`, `env.guarded_exec.scripts.${k}`);
        }
        if (!isNonEmptyString(v)) {
          push("GUARDED_EXEC_ENV_INVALID", `env.guarded_exec.scripts.${k}: required non-empty script path`, `env.guarded_exec.scripts.${k}`);
        }
      }
    }
  }
  const allowed = raw["allowed_commands"];
  if (
    !Array.isArray(allowed) ||
    allowed.length === 0 ||
    !allowed.every((entry) => Array.isArray(entry) && entry.length > 0 && entry.every((tok) => isNonEmptyString(tok)))
  ) {
    push("GUARDED_EXEC_ENV_INVALID", "env.guarded_exec.allowed_commands: must be a non-empty list of non-empty argv prefix lists", "env.guarded_exec.allowed_commands");
  }
  const sentinel = raw["expect_sentinel"];
  if (sentinel !== undefined) {
    if (
      !isPlainObject(sentinel) ||
      !isNonEmptyString(sentinel["file"]) ||
      !SAFE_SENTINEL_NAME.test(sentinel["file"]) ||
      sentinel["file"] === "." ||
      sentinel["file"] === ".." ||
      typeof sentinel["lines"] !== "number" ||
      !Number.isInteger(sentinel["lines"]) ||
      sentinel["lines"] < 0
    ) {
      push(
        "GUARDED_EXEC_ENV_INVALID",
        "env.guarded_exec.expect_sentinel: must be { file: <safe filename>, lines: <non-negative integer> }",
        "env.guarded_exec.expect_sentinel",
      );
    }
  }
}

/** Teaching cross-requirements between declared env and the surfaces steps read:
 *  a scope expect needs env.scope_mission (the shipped `rig scope audit` read has
 *  --mission as a requiredOption); a tui_socket expect needs env.tui:true (the
 *  control socket exists only inside a provisioned TUI — without the opt-in the
 *  read would race a socket that never listens). Load-time teaching beats a
 *  runtime surprise. */
function validateEnvStepCrossRequirements(
  env: Record<string, unknown> | undefined,
  steps: unknown[],
  push: (code: ValidationErrorCode, message: string, path: string) => void,
): void {
  const surfacesRead: Set<string> = new Set();
  const state = { drivesTui: false };
  steps.forEach((step) => {
    if (!isPlainObject(step)) return;
    const ex = step["expect"];
    if (isPlainObject(ex) && typeof ex["surface"] === "string") surfacesRead.add(ex["surface"]);
    if ("tui" in step) state.drivesTui = true;
  });

  if (surfacesRead.has("scope")) {
    const mission = env?.["scope_mission"];
    if (typeof mission !== "string" || mission.length === 0) {
      push(
        "SCOPE_MISSION_MISSING",
        "env.scope_mission: required (non-empty string) when any step expects the scope surface — the shipped read is `rig scope audit --mission <name> --json` and --mission is a requiredOption",
        "env.scope_mission",
      );
    }
  }
  if ((surfacesRead.has("tui_socket") || surfacesRead.has("tui_view") || state.drivesTui) && env?.["tui"] !== true) {
    push(
      "TUI_NOT_DECLARED",
      "env.tui: true is required when any step expects the tui_socket or tui_view surface, or runs the tui action — the control socket exists only inside the TUI the pipeline provisions on opt-in",
      "env.tui",
    );
  }
}

function validateStep(
  step: unknown,
  i: number,
  topologyKind: "stub" | "real",
  push: (code: ValidationErrorCode, message: string, path: string) => void,
): void {
  const base = `steps[${String(i)}]`;
  if (!isPlainObject(step)) {
    push("STEP_NOT_OBJECT", `${base}: each step must be a single-key mapping`, base);
    return;
  }
  const keys = Object.keys(step);
  if (keys.length !== 1) {
    push(
      "STEP_NOT_SINGLE_KEY",
      `${base}: a step must have exactly one verb key, found [${keys.join(", ")}]`,
      base,
    );
    return;
  }
  const verb = must(keys[0]);
  const value = step[verb];
  const isAction = (ACTION_VERBS as readonly string[]).includes(verb);
  if (verb !== "expect" && !isAction) {
    push(
      "UNKNOWN_STEP_VERB",
      `${base}: unknown step verb "${verb}" — allowed: ${[...ACTION_VERBS, "expect"].join(", ")}`,
      `${base}.${verb}`,
    );
    return;
  }

  if (verb === "expect") validateExpect(value, `${base}.expect`, push);
  else if (verb === "emit") validateEmit(value, `${base}.emit`, topologyKind, push);
  else if (verb === "daemon") validateDaemon(value, `${base}.daemon`, push);
  else if (verb === "up") validateUp(value, `${base}.up`, push);
  else if (verb === "workflow") validateWorkflow(value, `${base}.workflow`, push);
  else if (verb === "queue_handoff") validateQueueHandoff(value, `${base}.queue_handoff`, push);
  else if (verb === "queue_update") validateQueueUpdate(value, `${base}.queue_update`, push);
  else if (verb === "tui" && tuiActionLine(value) === null) {
    push(
      "TUI_ACTION_INVALID",
      `${base}.tui: must be exactly { rig: <name> } (letters, digits, '.', '_' or '-', at most 100) — the action sends only the TUI's own \`rig <name>\` drill`,
      `${base}.tui`,
    );
  }
  // Other action verbs (up/down/send/restart/restore/mutate/policy/seed_regression)
  // carry free-form payloads the runner interprets; no schema gate at v1.
}

function validateExpect(
  value: unknown,
  path: string,
  push: (code: ValidationErrorCode, message: string, p: string) => void,
): void {
  if (!isPlainObject(value)) {
    push("EXPECT_NOT_OBJECT", `${path}: must be a mapping {surface, within?, seat?, match|contains|equals}`, path);
    return;
  }
  const surface = value["surface"];
  if (typeof surface === "string" && (RESERVED_SURFACES as readonly string[]).includes(surface)) {
    push(
      "RESERVED_EXPECT_SURFACE",
      `${path}.surface: "${surface}" is reserved, not readable — no shipped read verb exists for it ` +
        `(\`rig proof\` ships only \`add\`), so the format must not promise what the product cannot answer. ` +
        `Reserved until a read verb ships (PM ruling qitem-20260811092250-a80735bc); it re-enters the ` +
        `readable set by un-reserving then.`,
      `${path}.surface`,
    );
  } else if (typeof surface !== "string" || !(EXPECT_SURFACES as readonly string[]).includes(surface)) {
    push(
      "UNKNOWN_EXPECT_SURFACE",
      `${path}.surface: unknown surface ${JSON.stringify(surface)} — the shipped-observable set is: ${EXPECT_SURFACES.join(", ")}`,
      `${path}.surface`,
    );
  }
  const modes = EXPECT_MATCH_MODES.filter((m) => value[m] !== undefined);
  if (modes.length === 0) {
    push("EXPECT_MATCH_MODE_MISSING", `${path}: exactly one of match | contains | equals is required`, path);
  } else if (modes.length > 1) {
    push("EXPECT_MATCH_MODE_AMBIGUOUS", `${path}: only one of match | contains | equals is allowed, found [${modes.join(", ")}]`, path);
  }
  // 51-03: the declarative `equals` mapping (surface -> projection). Validated
  // here so an authoring error is a load-time teaching failure, not a scenario
  // that runs and compares nothing.
  if (value["equals"] !== undefined && !isPlainObject(value["equals"])) {
    // Guard finding: the legacy list form still parsed, so a scenario could name
    // surfaces without declaring HOW they compare — which is what left the
    // comparison to an injected placeholder. A-N1 makes the declarative mapping
    // the only scenario-facing form; refuse anything else at load and teach it.
    push(
      "EQUALS_NOT_DECLARATIVE",
      `${path}.equals: must be the DECLARATIVE mapping of surface -> projection, e.g. ` +
        `{ ps: { pluck: name }, queue: { pluck: destinationSession, rig: true } }. ` +
        `A bare list of surfaces names what to compare without declaring HOW, so the comparison cannot be honest.`,
      `${path}.equals`,
    );
  }
  if (isPlainObject(value["equals"])) {
    // A comparison needs at least TWO sides. One surface (or none) is vacuous by
    // construction — it passes whatever the data is.
    const declaredSurfaces = Object.keys(value["equals"]);
    if (declaredSurfaces.length < 2) {
      push(
        "EQUALS_TOO_FEW_SURFACES",
        `${path}.equals: needs at least TWO surfaces to compare, found ${String(declaredSurfaces.length)}` +
          `${declaredSurfaces.length ? ` (${declaredSurfaces.join(", ")})` : ""} — a one-sided equality passes ` +
          `regardless of the data and proves nothing.`,
        `${path}.equals`,
      );
    }
    for (const [surf, spec] of Object.entries(value["equals"])) {
      if (!(EXPECT_SURFACES as readonly string[]).includes(surf)) {
        push(
          "EQUALS_SURFACE_UNKNOWN",
          `${path}.equals.${surf}: not a readable surface — the shipped-observable set is: ${EXPECT_SURFACES.join(", ")}`,
          `${path}.equals.${surf}`,
        );
        continue;
      }
      if (!isPlainObject(spec)) {
        push("EQUALS_PROJECTION_INVALID", `${path}.equals.${surf}: must be a projection mapping, e.g. { pluck: name }`, `${path}.equals.${surf}`);
        continue;
      }
      for (const key of Object.keys(spec)) {
        if (!["pluck", "rig", "path", "join"].includes(key)) {
          push("EQUALS_PROJECTION_INVALID", `${path}.equals.${surf}.${key}: unknown projection key — allowed: pluck, rig, path, join`, `${path}.equals.${surf}.${key}`);
        }
      }
      if (spec["pluck"] !== undefined && typeof spec["pluck"] !== "string") {
        push("EQUALS_PROJECTION_INVALID", `${path}.equals.${surf}.pluck: must be a field name string`, `${path}.equals.${surf}.pluck`);
      }
      if (spec["path"] !== undefined && typeof spec["path"] !== "string") {
        // was accepted at load and then threw `path.split is not a function` at
        // runtime — a TypeError must never be the first signal.
        push("EQUALS_PROJECTION_INVALID", `${path}.equals.${surf}.path: must be a dot-path string`, `${path}.equals.${surf}.path`);
      }
      // workspaces-o9o.172: join is two or more field names, and never beside pluck (a projection takes one shape).
      if (spec["join"] !== undefined && (!Array.isArray(spec["join"]) || spec["join"].length < 2 || !spec["join"].every((k) => typeof k === "string" && k.length > 0))) {
        push("EQUALS_PROJECTION_INVALID", `${path}.equals.${surf}.join: must be a list of two or more field names`, `${path}.equals.${surf}.join`);
      }
      if (spec["join"] !== undefined && spec["pluck"] !== undefined) {
        push("EQUALS_PROJECTION_INVALID", `${path}.equals.${surf}: join and pluck cannot both be declared`, `${path}.equals.${surf}`);
      }
      if (spec["rig"] !== undefined && typeof spec["rig"] !== "boolean") {
        push("EQUALS_PROJECTION_INVALID", `${path}.equals.${surf}.rig: must be a boolean`, `${path}.equals.${surf}.rig`);
      }
    }
  }

  if (value["within"] !== undefined) {
    if (typeof value["within"] !== "string" || !DURATION_RE.test(value["within"])) {
      push(
        "WITHIN_NOT_A_DURATION",
        `${path}.within: must be a relative poll duration (e.g. "5s", "500ms") — a wall-clock/absolute value is never an assertion input`,
        `${path}.within`,
      );
    }
  }
  validateExpectQuery(surface, value, path, push);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function validateExpectQuery(
  surface: unknown,
  value: Record<string, unknown>,
  path: string,
  push: (code: ValidationErrorCode, message: string, p: string) => void,
): void {
  const view = value["view"];
  const instance = value["instance"];
  const graphId = value["graph_id"];
  if (surface === "workflow") {
    if (view !== undefined && (typeof view !== "string" || !(WORKFLOW_EXPECT_VIEWS as readonly string[]).includes(view))) {
      push("EXPECT_QUERY_INVALID", `${path}.view: must be one of ${WORKFLOW_EXPECT_VIEWS.join(", ")}`, `${path}.view`);
    }
    if ((view === "show" || view === "trace") && !isNonEmptyString(instance)) {
      push("EXPECT_QUERY_INVALID", `${path}.instance: required when workflow view is "${view}"`, `${path}.instance`);
    }
    if (instance !== undefined && !isNonEmptyString(instance)) {
      push("EXPECT_QUERY_INVALID", `${path}.instance: must be a non-empty string`, `${path}.instance`);
    }
  } else if (surface === "graphs") {
    if (view !== undefined && (typeof view !== "string" || !(GRAPHS_EXPECT_VIEWS as readonly string[]).includes(view))) {
      push("EXPECT_QUERY_INVALID", `${path}.view: must be one of ${GRAPHS_EXPECT_VIEWS.join(", ")}`, `${path}.view`);
    }
    if (view === "inspect" && !isNonEmptyString(graphId)) {
      push("EXPECT_QUERY_INVALID", `${path}.graph_id: required when graphs view is "inspect"`, `${path}.graph_id`);
    }
    if (graphId !== undefined && !isNonEmptyString(graphId)) {
      push("EXPECT_QUERY_INVALID", `${path}.graph_id: must be a non-empty string`, `${path}.graph_id`);
    }
  } else if (surface === "queue") {
    if (view !== undefined && (typeof view !== "string" || !(QUEUE_EXPECT_VIEWS as readonly string[]).includes(view))) {
      push("EXPECT_QUERY_INVALID", `${path}.view: must be one of ${QUEUE_EXPECT_VIEWS.join(", ")}`, `${path}.view`);
    }
  }
}

function validateEmit(
  value: unknown,
  path: string,
  topologyKind: "stub" | "real",
  push: (code: ValidationErrorCode, message: string, p: string) => void,
): void {
  if (!isPlainObject(value)) {
    push("EMIT_NOT_OBJECT", `${path}: must be a mapping {seat, behavior, ...}`, path);
    return;
  }
  const behavior = value["behavior"];
  if (typeof behavior === "string" && (EMIT_BEHAVIORS as readonly string[]).includes(behavior)) return;
  if (
    typeof behavior === "string" &&
    (REAL_RUNTIME_ONLY_EMIT_BEHAVIORS as readonly string[]).includes(behavior)
  ) {
    if (topologyKind === "stub") {
      push(
        "USAGE_LIMIT_IN_STUB_TOPOLOGY",
        `${path}.behavior: "${behavior}" is real-runtime-only (the provider-usage lane is provider-identity-gated; a stub cannot honestly feed it) — it FAILS in a stub topology, never a silent no-op`,
        `${path}.behavior`,
      );
    }
    return; // permitted in a real topology
  }
  push(
    "UNKNOWN_EMIT_BEHAVIOR",
    `${path}.behavior: unknown behavior ${JSON.stringify(behavior)} — the stub repertoire is: ${EMIT_BEHAVIORS.join(", ")}`,
    `${path}.behavior`,
  );
}

/** workspaces-o9o.29: `up: { fails: { contains: "<text>" } }` expects the launch to FAIL (rig up exits non-zero) with
 *  the text in its output, so a launch-failure scenario can say what the failure must report. Only `fails` is checked
 *  here; the other `up` keys keep their current treatment. */
function validateUp(
  value: unknown,
  path: string,
  push: (code: ValidationErrorCode, message: string, p: string) => void,
): void {
  if (!isPlainObject(value) || value["fails"] === undefined) return;
  const fails = value["fails"];
  const keys = isPlainObject(fails) ? Object.keys(fails) : [];
  if (!isPlainObject(fails) || typeof fails["contains"] !== "string" || fails["contains"].length === 0 || keys.length !== 1) {
    push(
      "UP_FAILS_INVALID",
      `${path}.fails: must be { contains: "<text>" }, the text a failed launch's output must contain; a launch expected ` +
        `to fail with nothing named about its failure would pass on any failure, including the wrong one`,
      `${path}.fails`,
    );
  }
}

function validateDaemon(
  value: unknown,
  path: string,
  push: (code: ValidationErrorCode, message: string, p: string) => void,
): void {
  const op = isPlainObject(value) ? value["op"] : undefined;
  if (typeof op !== "string" || !(DAEMON_OPS as readonly string[]).includes(op)) {
    push(
      "UNKNOWN_DAEMON_OP",
      `${path}.op: unknown daemon op ${JSON.stringify(op)} — allowed: ${DAEMON_OPS.join(", ")} (the scenario-local daemon's lifecycle; distinct from the seat-level restart verb)`,
      `${path}.op`,
    );
    return;
  }
  const waitSentinel = isPlainObject(value) ? value["wait_sentinel"] : undefined;
  if (waitSentinel !== undefined) {
    if (
      !isNonEmptyString(waitSentinel) ||
      !SAFE_SENTINEL_NAME.test(waitSentinel) ||
      waitSentinel === "." ||
      waitSentinel === ".."
    ) {
      push(
        "GUARDED_EXEC_ENV_INVALID",
        `${path}.wait_sentinel: must be a safe workspace-relative filename without path separators`,
        `${path}.wait_sentinel`,
      );
    }
  }
}

function validateExpectFailField(
  expectFail: unknown,
  path: string,
  code: ValidationErrorCode,
  push: (c: ValidationErrorCode, message: string, p: string) => void,
): void {
  if (expectFail === undefined) return;
  if (!isPlainObject(expectFail) || !isNonEmptyString(expectFail["contains"])) {
    push(code, `${path}.expect_fail: must be { contains: "<non-empty text>" }`, `${path}.expect_fail`);
  }
}

function validateWorkflow(
  value: unknown,
  path: string,
  push: (code: ValidationErrorCode, message: string, p: string) => void,
): void {
  if (!isPlainObject(value)) {
    push("WORKFLOW_ACTION_INVALID", `${path}: must be a mapping { op, ... }`, path);
    return;
  }
  const op = value["op"];
  if (typeof op !== "string" || !(WORKFLOW_ACTION_OPS as readonly string[]).includes(op)) {
    push("WORKFLOW_ACTION_INVALID", `${path}.op: must be one of ${WORKFLOW_ACTION_OPS.join(", ")}`, `${path}.op`);
    return;
  }
  validateExpectFailField(value["expect_fail"], path, "WORKFLOW_ACTION_INVALID", push);
  if (value["as"] !== undefined && !isNonEmptyString(value["as"])) {
    push("WORKFLOW_ACTION_INVALID", `${path}.as: must be a non-empty alias string`, `${path}.as`);
  }
  switch (op) {
    case "instantiate":
      if (!isNonEmptyString(value["spec"])) push("WORKFLOW_ACTION_INVALID", `${path}.spec: required non-empty string`, `${path}.spec`);
      if (!isNonEmptyString(value["root_objective"])) push("WORKFLOW_ACTION_INVALID", `${path}.root_objective: required non-empty string`, `${path}.root_objective`);
      if (!isNonEmptyString(value["created_by"])) push("WORKFLOW_ACTION_INVALID", `${path}.created_by: required non-empty session`, `${path}.created_by`);
      break;
    case "project":
      if (!isNonEmptyString(value["instance"])) push("WORKFLOW_ACTION_INVALID", `${path}.instance: required non-empty string`, `${path}.instance`);
      if (!isNonEmptyString(value["current_packet"])) push("WORKFLOW_ACTION_INVALID", `${path}.current_packet: required non-empty string`, `${path}.current_packet`);
      if (typeof value["exit"] !== "string" || !(WORKFLOW_ACTION_EXITS as readonly string[]).includes(value["exit"])) {
        push("WORKFLOW_ACTION_INVALID", `${path}.exit: must be one of ${WORKFLOW_ACTION_EXITS.join(", ")}`, `${path}.exit`);
      }
      if (!isNonEmptyString(value["actor_session"])) push("WORKFLOW_ACTION_INVALID", `${path}.actor_session: required non-empty session`, `${path}.actor_session`);
      break;
    case "validate":
      if (!isNonEmptyString(value["spec"])) push("WORKFLOW_ACTION_INVALID", `${path}.spec: required non-empty string`, `${path}.spec`);
      break;
    case "route":
      if (!isNonEmptyString(value["instance"])) push("WORKFLOW_ACTION_INVALID", `${path}.instance: required non-empty string`, `${path}.instance`);
      if (!isNonEmptyString(value["to"])) push("WORKFLOW_ACTION_INVALID", `${path}.to: required non-empty target session`, `${path}.to`);
      if (!isNonEmptyString(value["actor_session"])) push("WORKFLOW_ACTION_INVALID", `${path}.actor_session: required non-empty session`, `${path}.actor_session`);
      break;
    case "resume":
      if (!isNonEmptyString(value["instance"])) push("WORKFLOW_ACTION_INVALID", `${path}.instance: required non-empty string`, `${path}.instance`);
      if (!isNonEmptyString(value["actor_session"])) push("WORKFLOW_ACTION_INVALID", `${path}.actor_session: required non-empty session`, `${path}.actor_session`);
      break;
    case "abort":
      if (!isNonEmptyString(value["instance"])) push("WORKFLOW_ACTION_INVALID", `${path}.instance: required non-empty string`, `${path}.instance`);
      if (!isNonEmptyString(value["actor_session"])) push("WORKFLOW_ACTION_INVALID", `${path}.actor_session: required non-empty session`, `${path}.actor_session`);
      if (!isNonEmptyString(value["reason"])) push("WORKFLOW_ACTION_INVALID", `${path}.reason: required non-empty string`, `${path}.reason`);
      break;
  }
}

function validateQueueHandoff(
  value: unknown,
  path: string,
  push: (code: ValidationErrorCode, message: string, p: string) => void,
): void {
  if (!isPlainObject(value)) {
    push("QUEUE_HANDOFF_INVALID", `${path}: must be a mapping { qitem, from, to, ... }`, path);
    return;
  }
  if (!isNonEmptyString(value["qitem"])) push("QUEUE_HANDOFF_INVALID", `${path}.qitem: required non-empty string`, `${path}.qitem`);
  if (!isNonEmptyString(value["from"])) push("QUEUE_HANDOFF_INVALID", `${path}.from: required non-empty session`, `${path}.from`);
  if (!isNonEmptyString(value["to"])) push("QUEUE_HANDOFF_INVALID", `${path}.to: required non-empty session`, `${path}.to`);
  if (value["on_receipt"] !== undefined && !isNonEmptyString(value["on_receipt"])) {
    push("QUEUE_HANDOFF_INVALID", `${path}.on_receipt: must be a non-empty file path`, `${path}.on_receipt`);
  }
  if (value["host"] !== undefined && !isNonEmptyString(value["host"])) {
    push("QUEUE_HANDOFF_INVALID", `${path}.host: must be a non-empty host id`, `${path}.host`);
  }
  if (value["as"] !== undefined && !isNonEmptyString(value["as"])) {
    push("QUEUE_HANDOFF_INVALID", `${path}.as: must be a non-empty alias string`, `${path}.as`);
  }
  validateExpectFailField(value["expect_fail"], path, "QUEUE_HANDOFF_INVALID", push);
}

function validateQueueUpdate(
  value: unknown,
  path: string,
  push: (code: ValidationErrorCode, message: string, p: string) => void,
): void {
  if (!isPlainObject(value)) {
    push("QUEUE_UPDATE_INVALID", `${path}: must be a mapping { qitem, actor, state, ... }`, path);
    return;
  }
  if (!isNonEmptyString(value["qitem"])) push("QUEUE_UPDATE_INVALID", `${path}.qitem: required non-empty string`, `${path}.qitem`);
  if (!isNonEmptyString(value["actor"])) push("QUEUE_UPDATE_INVALID", `${path}.actor: required non-empty session`, `${path}.actor`);
  if (!isNonEmptyString(value["state"])) push("QUEUE_UPDATE_INVALID", `${path}.state: required non-empty state`, `${path}.state`);
  validateExpectFailField(value["expect_fail"], path, "QUEUE_UPDATE_INVALID", push);
}
