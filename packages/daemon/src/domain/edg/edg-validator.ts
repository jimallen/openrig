// The only way to make a GraphSpec (workspaces-q0ygw.1.1): the wire form a seat submits (the RFC's snake_case, parsed from YAML or JSON by
// the caller) is checked against every invariant of the graph, and every broken one is reported, not only the first. Pure: no I/O.
//
// Invariants (names as in the design, .workspaces/handoffs/workspaces-q0ygw.1.md section 1):
//   INV-SCHEMA          version 1; only known fields at every level; Phase 1 accepts kind "exec" only.
//   INV-STEP-ID         ids match STEP_ID_PATTERN and are unique.
//   INV-DEPS-EXIST      every depends_on names a step of the graph.
//   INV-ACYCLIC         no dependency cycle.
//   INV-LITERAL-CLOSURE argv is a non-empty array of strings with a non-empty argv[0] and no NUL. Any program name is accepted (Jim, Q1).
//   INV-GUARD-SCOPE     a guard names only the step's own ancestors; all_deps_exit_code needs dependencies; and/or need a guard.
//   INV-LIMITS          every limit within its bounds; a value over a ceiling is refused, never clamped; steps <= max_nodes.
//   INV-REGEX-BOUND     every guard regex compiles and is at most 256 characters; it scans at most max_bytes (default 16 KiB).
//   INV-CWD-LEXICAL     a step cwd is relative, non-empty, with no ".." segment and no NUL (the WorkingDirectory port confines it for real).
//   INV-GRAPH-HASH      the accepted spec carries sha256 of its canonical JSON.
import { canonicalHash } from "./edg-hash.js";
import {
  EDG_LIMITS, EDG_SPEC_VERSION, ENV_NAME_PATTERN, GRAPH_ID_PATTERN, STEP_ID_PATTERN,
  type ConflictPolicy, type EdgGuard, type ExecStep, type GraphId, type GraphLimits, type GraphSpec, type GraphSpecBody, type GuardScalar, type StepId,
} from "./edg-types.js";

export type EdgRefusalCode =
  | "schema" | "unknown_field" | "version" | "unsupported_kind" | "graph_id" | "label" | "conflict_policy"
  | "step_id" | "duplicate_step_id" | "unknown_dependency" | "cycle" | "argv" | "cwd" | "env_allowlist"
  | "guard_shape" | "guard_scope" | "regex" | "limit";

/** One broken invariant: its code, where (a JSON-path-like location), and what to change. */
export interface EdgRefusal { readonly code: EdgRefusalCode; readonly at: string; readonly message: string }

export type GraphValidation =
  | { readonly ok: true; readonly spec: GraphSpec }
  | { readonly ok: false; readonly refusals: readonly EdgRefusal[] };

const GRAPH_FIELDS = new Set(["version", "graph_id", "label", "limits", "conflict_policy", "nodes"]);
const LIMIT_FIELDS = new Set(["max_nodes", "max_wall_ms", "default_timeout_ms", "max_output_bytes"]);
const STEP_FIELDS = new Set(["id", "kind", "argv", "cwd", "env_allowlist", "depends_on", "guard", "parallel_safe", "timeout_ms"]);
const DEFERRED_KINDS = new Set(["rig_action", "workflow_route"]);
const DEFERRED_GUARDS = new Set(["queue_exit_eq", "acceptance_verdict_in", "file_exists", "git_clean"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isScalar(value: unknown): value is GuardScalar {
  return value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
}

class Refusals {
  readonly list: EdgRefusal[] = [];
  add(code: EdgRefusalCode, at: string, message: string): void { this.list.push({ code, at, message }); }
  unknownFields(value: Record<string, unknown>, allowed: ReadonlySet<string>, at: string): void {
    for (const key of Object.keys(value)) if (!allowed.has(key)) this.add("unknown_field", `${at}.${key}`, `"${key}" is not a field here`);
  }
}

/** A whole number within [min, max], or the default when absent. Refuses (and answers the default) otherwise. */
function boundedInt(r: Refusals, value: unknown, at: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) { r.add("limit", at, "must be a whole number"); return fallback; }
  if (value < min || value > max) { r.add("limit", at, `must be within ${String(min)}..${String(max)}; it is not clamped`); return fallback; }
  return value;
}

function readLimits(r: Refusals, raw: unknown): GraphLimits {
  const L = EDG_LIMITS;
  if (raw === undefined) {
    return { maxNodes: L.maxNodes.default, maxWallMs: L.maxWallMs.default, defaultTimeoutMs: L.defaultTimeoutMs.default, maxOutputBytes: L.maxOutputBytes.default };
  }
  if (!isRecord(raw)) { r.add("schema", "$.limits", "limits must be an object"); return readLimits(r, undefined); }
  r.unknownFields(raw, LIMIT_FIELDS, "$.limits");
  const maxNodes = boundedInt(r, raw["max_nodes"], "$.limits.max_nodes", L.maxNodes.default, L.maxNodes.min, L.maxNodes.ceiling);
  const maxWallMs = boundedInt(r, raw["max_wall_ms"], "$.limits.max_wall_ms", L.maxWallMs.default, L.maxWallMs.min, L.maxWallMs.ceiling);
  const defaultTimeoutMs = boundedInt(r, raw["default_timeout_ms"], "$.limits.default_timeout_ms",
    Math.min(L.defaultTimeoutMs.default, maxWallMs), L.defaultTimeoutMs.min, maxWallMs);
  const maxOutputBytes = boundedInt(r, raw["max_output_bytes"], "$.limits.max_output_bytes", L.maxOutputBytes.default, L.maxOutputBytes.min, L.maxOutputBytes.ceiling);
  return { maxNodes, maxWallMs, defaultTimeoutMs, maxOutputBytes };
}

function readStepRef(r: Refusals, raw: Record<string, unknown>, at: string): StepId | null {
  const node = raw["node"];
  if (typeof node !== "string" || !STEP_ID_PATTERN.test(node)) { r.add("guard_shape", `${at}.node`, "node must name a step id"); return null; }
  return node as StepId;
}

function readRegex(r: Refusals, raw: Record<string, unknown>, at: string): { regex: string; maxBytes: number } | null {
  const regex = raw["regex"];
  const maxBytes = boundedInt(r, raw["max_bytes"], `${at}.max_bytes`, EDG_LIMITS.regexScanBytes.default, EDG_LIMITS.regexScanBytes.min, EDG_LIMITS.regexScanBytes.ceiling);
  if (typeof regex !== "string" || regex.length === 0) { r.add("regex", `${at}.regex`, "regex must be a non-empty string"); return null; }
  if (regex.length > EDG_LIMITS.regexChars) { r.add("regex", `${at}.regex`, `regex is longer than ${String(EDG_LIMITS.regexChars)} characters`); return null; }
  try { new RegExp(regex); } catch { r.add("regex", `${at}.regex`, "regex does not compile"); return null; }
  return { regex, maxBytes };
}

function readPath(r: Refusals, value: unknown, at: string): readonly string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > EDG_LIMITS.jsonPathSegments) {
    r.add("guard_shape", at, `path must be 1..${String(EDG_LIMITS.jsonPathSegments)} strings`); return null;
  }
  const out: string[] = [];
  for (const segment of value as readonly unknown[]) {
    if (typeof segment !== "string" || segment.length === 0 || segment.length > EDG_LIMITS.jsonPathSegmentChars) {
      r.add("guard_shape", at, "every path segment must be a non-empty string"); return null;
    }
    out.push(segment);
  }
  return out;
}

const GUARD_FIELDS: Record<string, readonly string[]> = {
  always: ["op"],
  exit_code: ["op", "node", "eq"],
  exit_code_not: ["op", "node", "neq"],
  all_deps_exit_code: ["op", "eq"],
  stdout_matches: ["op", "node", "regex", "max_bytes"],
  stderr_matches: ["op", "node", "regex", "max_bytes"],
  stdout_not_matches: ["op", "node", "regex", "max_bytes"],
  json_field_eq: ["op", "node", "path", "value"],
  json_field_in: ["op", "node", "path", "values"],
  and: ["op", "guards"],
  or: ["op", "guards"],
  not: ["op", "guard"],
};

/** A guard's shape; null when it is broken (the refusal is recorded). The steps it names are collected for INV-GUARD-SCOPE. */
function readGuard(r: Refusals, raw: unknown, at: string, named: StepId[], depth = 0): EdgGuard | null {
  if (depth > 16) { r.add("guard_shape", at, "guards nest deeper than 16"); return null; }
  if (!isRecord(raw)) { r.add("guard_shape", at, "a guard must be an object"); return null; }
  const op = raw["op"];
  if (typeof op !== "string") { r.add("guard_shape", `${at}.op`, "op must be a string"); return null; }
  if (DEFERRED_GUARDS.has(op)) { r.add("guard_shape", `${at}.op`, `"${op}" is not a Phase 1 guard (use an exec step and an exit_code guard)`); return null; }
  const fields = GUARD_FIELDS[op];
  if (fields === undefined) { r.add("guard_shape", `${at}.op`, `unknown guard op "${op}"`); return null; }
  r.unknownFields(raw, new Set(fields), at);
  const intField = (key: string): number | null => {
    const v = raw[key];
    if (typeof v !== "number" || !Number.isSafeInteger(v)) { r.add("guard_shape", `${at}.${key}`, `${key} must be a whole number`); return null; }
    return v;
  };
  const sub = (key: string): readonly EdgGuard[] | null => {
    const list = raw[key];
    if (!Array.isArray(list) || list.length === 0) { r.add("guard_scope", `${at}.${key}`, `${op} needs at least one guard`); return null; }
    const out: EdgGuard[] = [];
    let ok = true;
    (list as readonly unknown[]).forEach((g, i) => { const read = readGuard(r, g, `${at}.${key}[${String(i)}]`, named, depth + 1); if (read) out.push(read); else ok = false; });
    return ok ? out : null;
  };
  switch (op) {
    case "always": return { op };
    case "all_deps_exit_code": { const eq = intField("eq"); return eq === null ? null : { op, eq }; }
    case "exit_code": { const step = readStepRef(r, raw, at); const eq = intField("eq"); if (step) named.push(step); return step && eq !== null ? { op, step, eq } : null; }
    case "exit_code_not": { const step = readStepRef(r, raw, at); const neq = intField("neq"); if (step) named.push(step); return step && neq !== null ? { op, step, neq } : null; }
    case "stdout_matches":
    case "stderr_matches":
    case "stdout_not_matches": {
      const step = readStepRef(r, raw, at); const rx = readRegex(r, raw, at); if (step) named.push(step);
      return step && rx ? { op, step, regex: rx.regex, maxBytes: rx.maxBytes } : null;
    }
    case "json_field_eq": {
      const step = readStepRef(r, raw, at); const path = readPath(r, raw["path"], `${at}.path`); const value = raw["value"]; if (step) named.push(step);
      if (!isScalar(value)) { r.add("guard_shape", `${at}.value`, "value must be a string, number, boolean or null"); return null; }
      return step && path ? { op, step, path, value } : null;
    }
    case "json_field_in": {
      const step = readStepRef(r, raw, at); const path = readPath(r, raw["path"], `${at}.path`); const values = raw["values"]; if (step) named.push(step);
      if (!Array.isArray(values) || values.length === 0 || !(values as readonly unknown[]).every(isScalar)) {
        r.add("guard_shape", `${at}.values`, "values must be a non-empty array of strings, numbers, booleans or null"); return null;
      }
      return step && path ? { op, step, path, values: values as readonly GuardScalar[] } : null;
    }
    case "and": case "or": { const guards = sub("guards"); return guards ? { op, guards } : null; }
    case "not": { const inner = readGuard(r, raw["guard"], `${at}.guard`, named, depth + 1); return inner ? { op, guard: inner } : null; }
    default: return null;
  }
}

interface DraftStep { at: string; step: Omit<ExecStep, "guard">; rawGuard: unknown; guardAt: string }

function readStep(r: Refusals, raw: unknown, at: string, limits: GraphLimits): DraftStep | null {
  if (!isRecord(raw)) { r.add("schema", at, "a node must be an object"); return null; }
  r.unknownFields(raw, STEP_FIELDS, at);
  const id = raw["id"];
  const kind = raw["kind"];
  let ok = true;
  if (typeof id !== "string" || !STEP_ID_PATTERN.test(id)) { r.add("step_id", `${at}.id`, "id must match ^[a-z0-9][a-z0-9_-]{0,63}$"); ok = false; }
  if (kind !== "exec") {
    r.add("unsupported_kind", `${at}.kind`, typeof kind === "string" && DEFERRED_KINDS.has(kind) ? `kind "${kind}" lands in Phase 3; Phase 1 runs "exec" only` : `kind must be "exec"`);
    ok = false;
  }
  const argv = raw["argv"];
  if (!Array.isArray(argv) || argv.length === 0) { r.add("argv", `${at}.argv`, "argv must be a non-empty array"); ok = false; }
  else {
    (argv as readonly unknown[]).forEach((word, i) => {
      if (typeof word !== "string") { r.add("argv", `${at}.argv[${String(i)}]`, "every argv element must be a string"); ok = false; }
      else if (word.includes("\0")) { r.add("argv", `${at}.argv[${String(i)}]`, "an argv element may not contain NUL"); ok = false; }
    });
    if (typeof argv[0] === "string" && argv[0].length === 0) { r.add("argv", `${at}.argv[0]`, "the program (argv[0]) may not be empty"); ok = false; }
  }
  const cwd = raw["cwd"];
  if (cwd !== undefined) {
    if (typeof cwd !== "string" || cwd.length === 0) { r.add("cwd", `${at}.cwd`, "cwd must be a non-empty string"); ok = false; }
    else if (cwd.includes("\0") || cwd.startsWith("/") || /^[A-Za-z]:[\\/]/.test(cwd) || cwd.split(/[\\/]/).includes("..")) {
      r.add("cwd", `${at}.cwd`, "cwd must be relative to the invocation directory, with no \"..\" segment"); ok = false;
    }
  }
  const env = raw["env_allowlist"];
  if (env !== undefined) {
    if (!Array.isArray(env) || !(env as readonly unknown[]).every((name) => typeof name === "string" && ENV_NAME_PATTERN.test(name))
      || new Set(env).size !== env.length) {
      r.add("env_allowlist", `${at}.env_allowlist`, "env_allowlist must be unique variable names"); ok = false;
    }
  }
  const deps = raw["depends_on"];
  const dependsOn: StepId[] = [];
  if (deps !== undefined) {
    if (!Array.isArray(deps)) { r.add("schema", `${at}.depends_on`, "depends_on must be an array of step ids"); ok = false; }
    else for (const [i, dep] of (deps as readonly unknown[]).entries()) {
      if (typeof dep !== "string" || !STEP_ID_PATTERN.test(dep)) { r.add("step_id", `${at}.depends_on[${String(i)}]`, "depends_on must name step ids"); ok = false; }
      else dependsOn.push(dep as StepId);
    }
  }
  const parallel = raw["parallel_safe"];
  if (parallel !== undefined && typeof parallel !== "boolean") { r.add("schema", `${at}.parallel_safe`, "parallel_safe must be true or false"); ok = false; }
  const timeoutMs = boundedInt(r, raw["timeout_ms"], `${at}.timeout_ms`, limits.defaultTimeoutMs, EDG_LIMITS.defaultTimeoutMs.min, limits.maxWallMs);
  if (!ok || typeof id !== "string" || !Array.isArray(argv)) return null;
  const step: Omit<ExecStep, "guard"> = {
    id: id as StepId, kind: "exec", argv: [...(argv as readonly string[])],
    ...(typeof cwd === "string" ? { cwd } : {}),
    ...(Array.isArray(env) ? { envAllowlist: [...(env as readonly string[])] } : {}),
    dependsOn, parallelSafe: parallel === true, timeoutMs,
  };
  return { at, step, rawGuard: raw["guard"], guardAt: `${at}.guard` };
}

/** Every step's ancestors (transitive depends_on), or the steps on a cycle when there is one. */
function ancestry(steps: readonly Omit<ExecStep, "guard">[]): { ancestors: Map<StepId, Set<StepId>>; cycle: StepId[] | null } {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const ancestors: Map<StepId, Set<StepId>> = new Map();
  const state: Map<StepId, "visiting" | "done"> = new Map();
  let cycle: StepId[] | null = null;
  const visit = (id: StepId, trail: StepId[]): Set<StepId> => {
    const known = ancestors.get(id);
    if (known) return known;
    if (state.get(id) === "visiting") { cycle ??= [...trail.slice(trail.indexOf(id)), id]; return new Set(); }
    state.set(id, "visiting");
    const own: Set<StepId> = new Set();
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(dep)) continue;
      own.add(dep);
      for (const a of visit(dep, [...trail, id])) own.add(a);
    }
    state.set(id, "done");
    ancestors.set(id, own);
    return own;
  };
  for (const s of steps) visit(s.id, []);
  return { ancestors, cycle };
}

/** The only constructor of a GraphSpec: every invariant checked, every broken one reported. */
export function validateGraph(input: unknown): GraphValidation {
  const r = new Refusals();
  if (!isRecord(input)) return { ok: false, refusals: [{ code: "schema", at: "$", message: "a graph must be an object" }] };
  r.unknownFields(input, GRAPH_FIELDS, "$");
  if (input["version"] !== EDG_SPEC_VERSION) r.add("version", "$.version", "version must be 1");
  const graphIdRaw = input["graph_id"];
  if (graphIdRaw !== undefined && (typeof graphIdRaw !== "string" || !GRAPH_ID_PATTERN.test(graphIdRaw))) {
    r.add("graph_id", "$.graph_id", "graph_id must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$");
  }
  const labelRaw = input["label"];
  if (labelRaw !== undefined && (typeof labelRaw !== "string" || labelRaw.length > EDG_LIMITS.labelChars)) {
    r.add("label", "$.label", `label must be a string of at most ${String(EDG_LIMITS.labelChars)} characters`);
  }
  const policyRaw = input["conflict_policy"];
  if (policyRaw !== undefined && policyRaw !== "fail_closed" && policyRaw !== "jev") r.add("conflict_policy", "$.conflict_policy", "conflict_policy must be fail_closed or jev");
  const conflictPolicy: ConflictPolicy = policyRaw === "jev" ? "jev" : "fail_closed";
  const limits = readLimits(r, input["limits"]);

  const nodes = input["nodes"];
  if (!Array.isArray(nodes) || nodes.length === 0) {
    r.add("schema", "$.nodes", "nodes must be a non-empty array");
    return { ok: false, refusals: r.list };
  }
  if (nodes.length > limits.maxNodes) r.add("limit", "$.nodes", `${String(nodes.length)} nodes is more than max_nodes ${String(limits.maxNodes)}`);
  const drafts: DraftStep[] = [];
  (nodes as readonly unknown[]).forEach((n, i) => { const d = readStep(r, n, `$.nodes[${String(i)}]`, limits); if (d) drafts.push(d); });

  const seen: Set<StepId> = new Set();
  for (const d of drafts) {
    if (seen.has(d.step.id)) r.add("duplicate_step_id", `${d.at}.id`, `step id "${d.step.id}" is used twice`);
    seen.add(d.step.id);
  }
  for (const d of drafts) {
    d.step.dependsOn.forEach((dep, i) => { if (!seen.has(dep)) r.add("unknown_dependency", `${d.at}.depends_on[${String(i)}]`, `"${dep}" is not a step of this graph`); });
  }
  const { ancestors, cycle } = ancestry(drafts.map((d) => d.step));
  if (cycle) r.add("cycle", "$.nodes", `dependency cycle: ${cycle.join(" -> ")}`);

  const steps: ExecStep[] = [];
  for (const d of drafts) {
    const named: StepId[] = [];
    let guard: EdgGuard | null;
    if (d.rawGuard === undefined) guard = d.step.dependsOn.length > 0 ? { op: "all_deps_exit_code", eq: 0 } : { op: "always" };
    else guard = readGuard(r, d.rawGuard, d.guardAt, named);
    if (guard === null) continue;
    const mine: ReadonlySet<StepId> = ancestors.get(d.step.id) ?? new Set();
    for (const ref of named) if (!mine.has(ref)) r.add("guard_scope", d.guardAt, `the guard names "${ref}", which is not an ancestor of "${d.step.id}"`);
    if (usesAllDeps(guard) && d.step.dependsOn.length === 0) r.add("guard_scope", d.guardAt, "all_deps_exit_code on a step with no depends_on");
    steps.push({ ...d.step, guard });
  }
  if (r.list.length > 0) return { ok: false, refusals: r.list };

  const body: Omit<GraphSpecBody, "graphHash"> = {
    version: EDG_SPEC_VERSION,
    ...(typeof graphIdRaw === "string" ? { graphId: graphIdRaw as GraphId } : {}),
    ...(typeof labelRaw === "string" ? { label: labelRaw } : {}),
    limits, conflictPolicy, steps,
  };
  const spec = { ...body, graphHash: canonicalHash(body) } as GraphSpec;  // the brand is minted here and nowhere else
  return { ok: true, spec };
}

function usesAllDeps(guard: EdgGuard): boolean {
  switch (guard.op) {
    case "all_deps_exit_code": return true;
    case "and": case "or": return guard.guards.some(usesAllDeps);
    case "not": return usesAllDeps(guard.guard);
    default: return false;
  }
}
