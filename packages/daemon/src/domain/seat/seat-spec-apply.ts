// OF-283: `rig seat apply-spec`. A seat retains some spec fields on its node, and launches read them from the database:
// - a Pi seat's three (env_passthrough, model_overrides, pi.link_operator_models), written when the node is created;
// - a Claude Code seat's three (remote_control, ask_in_modal, code_mode: nodes.remote_control, nodes.ask_in_modal, nodes.code_mode),
//   written at creation and
//   when `rig up` relaunches the member from the spec, and read by seat launch, restore and handover.
// So a later change to the spec reaches an existing seat only through `rig up` or this explicit step. This module is the pure
// part, for both runtimes: what the spec says, what the node retains, and the per-field difference between them. It reads no
// file and no database (the service does), and it prints no environment VALUE: an env_passthrough entry is a variable NAME,
// and nothing here ever holds a value.
import type { Runtime } from "../runtime.js";
import { resolveSpecCodeModeDeclaration, type PiSkillOverride } from "../provider/ports.js";
import type { RigSpecPodMember } from "../rigspec-types.js";
import { PI_ENV_PASSTHROUGH_MAX, piEnvPassthroughRefusal } from "../runner-vocabulary.js";

/** Runtimes whose seat identity fields (`agent_ref`, `profile`) `rig seat apply-spec` can realign. */
export const APPLY_SPEC_IDENTITY_RUNTIMES: readonly ["pi", "claude-code", "codex", "agy"] = ["pi", "claude-code", "codex", "agy"] as const satisfies readonly Runtime[];
export type ApplySpecIdentityRuntime = (typeof APPLY_SPEC_IDENTITY_RUNTIMES)[number];

export function isApplySpecIdentityRuntime(runtime: string | null | undefined): runtime is ApplySpecIdentityRuntime {
  return runtime === "pi" || runtime === "claude-code" || runtime === "codex" || runtime === "agy";
}

/** Whether `apply-spec` owns runtime-specific retained fields beyond identity (`agent_ref`, `profile`). */
export function hasRetainedSpecFields(runtime: ApplySpecIdentityRuntime): boolean {
  return runtime === "pi" || runtime === "claude-code";
}

export type ModelOverrides = Record<string, Record<string, { contextWindow: number }>>;

/** The three fields as a node retains them. `modelOverrides` undefined = none; `piLinkOperatorModels` false = not declared. */
export interface RetainedPiFields {
  envPassthrough: string[];
  modelOverrides: ModelOverrides | undefined;
  piLinkOperatorModels: boolean;
  piSkills?: readonly PiSkillOverride[] | undefined;
}

export type PiRetainedFieldName = "env_passthrough" | "model_overrides" | "pi.link_operator_models" | "pi.skills";
export type ClaudeRetainedFieldName = "remote_control" | "ask_in_modal" | "code_mode" | "chrome";
export type RetainedFieldName = PiRetainedFieldName | ClaudeRetainedFieldName;

export interface RetainedFieldDiff {
  field: RetainedFieldName;
  /** What the node holds, as display strings (names, override keys with their window, binary flags as ["true"] / [], or tri-state code_mode as ["true"] / ["false"] / []). */
  retained: string[];
  /** What the spec says, in the same form. */
  spec: string[];
  changed: boolean;
}

/** The three fields as the spec member says them: an absent field is "none", which clears the retained one. */
export function specRetainedFields(member: Pick<RigSpecPodMember, "envPassthrough" | "modelOverrides" | "piLinkOperatorModels" | "piSkills">): RetainedPiFields {
  return {
    envPassthrough: [...(member.envPassthrough ?? [])],
    modelOverrides: member.modelOverrides,
    piLinkOperatorModels: member.piLinkOperatorModels === true,
    ...(member.piSkills && member.piSkills.length > 0 ? { piSkills: [...member.piSkills] } : {}),
  };
}

/** One display entry per override: `<provider>/<model> contextWindow=<tokens>`. Sorted, so equal sets read equal. */
export function describeModelOverrides(overrides: ModelOverrides | undefined): string[] {
  if (!overrides) return [];
  return Object.entries(overrides).flatMap(([provider, models]) =>
    Object.entries(models).map(([model, entry]) => `${provider}/${model} contextWindow=${String(entry.contextWindow)}`)).sort();
}

/** The env names are an ordered list (the spec's order is what is stored); a reorder is a change. */
export function diffRetainedPiFields(retained: RetainedPiFields, spec: RetainedPiFields): RetainedFieldDiff[] {
  const env = (r: RetainedPiFields) => [...r.envPassthrough];
  const models = (r: RetainedPiFields) => describeModelOverrides(r.modelOverrides);
  const link = (r: RetainedPiFields) => (r.piLinkOperatorModels ? ["true"] : []);
  const skills = (r: RetainedPiFields) => [...(r.piSkills ?? [])];
  const row = (field: RetainedFieldName, read: (r: RetainedPiFields) => string[]): RetainedFieldDiff => {
    const a = read(retained);
    const b = read(spec);
    return { field, retained: a, spec: b, changed: JSON.stringify(a) !== JSON.stringify(b) };
  };
  return [row("env_passthrough", env), row("model_overrides", models), row("pi.link_operator_models", link), row("pi.skills", skills)];
}

/** Single-field diff for a Pi surge seat inheriting `env_passthrough` from its base member (workspaces-qfjq.3). */
export function diffRetainedPiEnvPassthrough(retained: readonly string[], spec: readonly string[]): RetainedFieldDiff {
  const a = [...retained];
  const b = [...spec];
  return { field: "env_passthrough", retained: a, spec: b, changed: JSON.stringify(a) !== JSON.stringify(b) };
}

/**
 * Pure BR-3 validator for `rig seat set-env-passthrough` (workspaces-qfjq.3). Names only — never values.
 * Refuses empty lists unless `clear` is explicit, enforces `PI_ENV_PASSTHROUGH_MAX`, duplicates, and every BR-3 refusal.
 */
export function validateSeatEnvPassthroughNames(
  names: readonly unknown[],
  opts: { clear: boolean },
): { ok: true; names: string[] } | { ok: false; code: "env_passthrough_conflict" | "invalid_env_passthrough"; message: string } {
  if (opts.clear) {
    if (names.length > 0) {
      return { ok: false, code: "env_passthrough_conflict", message: "Pass either --env <name> or --clear, not both." };
    }
    return { ok: true, names: [] };
  }
  if (names.length === 0) {
    return { ok: false, code: "invalid_env_passthrough", message: "env_passthrough must be a non-empty list of environment variable names (or pass --clear)." };
  }
  if (names.length > PI_ENV_PASSTHROUGH_MAX) {
    return { ok: false, code: "invalid_env_passthrough", message: `env_passthrough: at most ${String(PI_ENV_PASSTHROUGH_MAX)} names.` };
  }
  const seen: Set<string> = new Set();
  const validated: string[] = [];
  for (const raw of names) {
    if (typeof raw !== "string") {
      return { ok: false, code: "invalid_env_passthrough", message: "env_passthrough: every entry must be an environment variable name (a string)." };
    }
    const refusal = piEnvPassthroughRefusal(raw);
    if (refusal) {
      return { ok: false, code: "invalid_env_passthrough", message: `env_passthrough: ${raw} ${refusal}` };
    }
    if (seen.has(raw)) {
      return { ok: false, code: "invalid_env_passthrough", message: `env_passthrough: ${raw} is listed twice.` };
    }
    seen.add(raw);
    validated.push(raw);
  }
  return { ok: true, names: validated };
}

/**
 * Pure policy for `rig seat set-env-passthrough` (workspaces-qfjq.3 refined threat line):
 * - A seat whose spec member declares `runtime: "pi"` (base or surge) may receive ONLY a subset of its own member's `env_passthrough`.
 * - A runtime-switched Pi seat whose spec member declares a non-Pi runtime may receive ONLY a subset of the union of `env_passthrough`
 *   declared by the rig's `runtime: "pi"` members.
 * Names only — never values.
 */
export function allowedSeatEnvPassthroughNames(
  spec: { pods: readonly { members: readonly Pick<RigSpecPodMember, "runtime" | "envPassthrough">[] }[] },
  member: Pick<RigSpecPodMember, "runtime" | "envPassthrough">,
): { scope: "member" | "rig_pi_union"; names: string[] } {
  if (member.runtime === "pi") {
    const names = [...new Set(member.envPassthrough ?? [])].filter((n) => piEnvPassthroughRefusal(n) === null);
    return { scope: "member", names };
  }
  const union: Set<string> = new Set();
  for (const pod of spec.pods) {
    for (const m of pod.members) {
      if (m.runtime !== "pi") continue;
      for (const name of m.envPassthrough ?? []) {
        if (piEnvPassthroughRefusal(name) === null) union.add(name);
      }
    }
  }
  return { scope: "rig_pi_union", names: [...union].sort() };
}

/** Check that every requested name lies in the allowed set; returns disallowed variable names only (never values). */
export function checkSeatEnvPassthroughAllowed(
  requested: readonly string[],
  allowed: readonly string[],
): { ok: true } | { ok: false; disallowed: string[] } {
  const allowedSet = new Set(allowed);
  const disallowed = requested.filter((name) => !allowedSet.has(name));
  return disallowed.length === 0 ? { ok: true } : { ok: false, disallowed };
}

/** The names the apply adds to and removes from env_passthrough, for the audit line. */
export function envNameChanges(retained: string[], spec: string[]): { added: string[]; removed: string[] } {
  return { added: spec.filter((n) => !retained.includes(n)), removed: retained.filter((n) => !spec.includes(n)) };
}

/** A Claude Code seat's retained launch fields. `codeModeDeclaration` preserves tri-state `nodes.code_mode` (`true` = 1, `false` = 0, `null` = NULL). */
export interface RetainedClaudeFields {
  remoteControl: boolean;
  chrome?: boolean;
  askInModal: boolean;
  codeMode: boolean;
  codeModeDeclaration?: boolean | null | undefined;
}

function claudeCodeModeTriState(fields: RetainedClaudeFields): boolean | null {
  if (fields.codeModeDeclaration !== undefined) return fields.codeModeDeclaration;
  return fields.codeMode ? true : null;
}

function displayTriStateCodeMode(value: boolean | null): string[] {
  if (value === true) return ["true"];
  if (value === false) return ["false"];
  return [];
}

/** The Claude fields as the spec member states them. An explicit `code_mode: true`/`false` writes `1`/`0`;
 *  when the spec omits `code_mode`, an existing operator opt-out (`0`) is preserved while an explicit `1` withdraws to `NULL`. */
export function specClaudeFields(
  member: Pick<RigSpecPodMember, "remoteControl" | "askInModal" | "codeMode" | "chrome">,
  retained?: RetainedClaudeFields,
): RetainedClaudeFields {
  const retainedDecl = retained ? claudeCodeModeTriState(retained) : null;
  const codeModeDeclaration = resolveSpecCodeModeDeclaration({
    memberCodeMode: member.codeMode,
    memberRemoteControl: member.remoteControl,
    existingCodeMode: retainedDecl,
  });
  return {
    remoteControl: member.remoteControl === true,
    chrome: member.chrome === true,
    askInModal: member.askInModal === true,
    codeMode: codeModeDeclaration === true,
    codeModeDeclaration,
  };
}

/** One row per field, in pi.link_operator_models' display form: ["true"] when declared true, ["false"] when explicitly opted out, [] when undeclared. */
export function diffRetainedClaudeFields(retained: RetainedClaudeFields, spec: RetainedClaudeFields): RetainedFieldDiff[] {
  const row = (field: ClaudeRetainedFieldName, read: (r: RetainedClaudeFields) => boolean): RetainedFieldDiff => {
    const a = read(retained);
    const b = read(spec);
    return { field, retained: a ? ["true"] : [], spec: b ? ["true"] : [], changed: a !== b };
  };
  const retainedCm = claudeCodeModeTriState(retained);
  const specCm = claudeCodeModeTriState(spec);
  return [
    row("remote_control", (r) => r.remoteControl),
    row("ask_in_modal", (r) => r.askInModal),
    { field: "code_mode", retained: displayTriStateCodeMode(retainedCm), spec: displayTriStateCodeMode(specCm), changed: retainedCm !== specCm },
    row("chrome", (r) => r.chrome === true),
  ];
}

// A seat's identity fields: agent_ref and profile (nodes.agent_ref, nodes.profile), the same columns for every runtime. A fresh
// launch from the spec refuses a seat whose recorded values differ from its member's ("a fresh launch never changes a seat's
// identity"). A seat removed and re-added with `rig add`, or a rig-here surge seat, records agent_ref as an absolute `path:`
// into the release it was added from, while the spec says `local:...`; apply-spec is the explicit, audited step that realigns
// them. The comparison is the one readSeatStartupFromSpec makes (absent = null), so a realigned seat passes it.
export type IdentityFieldName = "agent_ref" | "profile";

export interface IdentityFieldDiff {
  field: IdentityFieldName;
  retained: string | null;
  spec: string | null;
  changed: boolean;
}

export function diffSeatIdentity(
  retained: { agentRef: string | null; profile: string | null },
  spec: { agentRef: string | null | undefined; profile: string | null | undefined },
): IdentityFieldDiff[] {
  const row = (field: IdentityFieldName, a: string | null | undefined, b: string | null | undefined): IdentityFieldDiff =>
    ({ field, retained: a ?? null, spec: b ?? null, changed: (a ?? null) !== (b ?? null) });
  return [row("agent_ref", retained.agentRef, spec.agentRef), row("profile", retained.profile, spec.profile)];
}

/** Facts read by the application service for a spec-application decision. */
type ApplySeatSpecFacts =
  | { kind: "identity-only" }
  | { kind: "pi-env-only"; retained: string[] }
  | { kind: Extract<Runtime, "claude-code">; retained: RetainedClaudeFields }
  | { kind: "pi"; retained: RetainedPiFields; unreadable: ReadonlySet<RetainedFieldName> };
interface ApplySeatSpecDecision {
  fields: RetainedFieldDiff[];
  identity: IdentityFieldDiff[];
  envAdded: string[];
  envRemoved: string[];
  retainedWrite: import("./seat-writer.js").DeclaredRetainedFields;
}
type ApplySeatSpecInput =
  | { phase: "eligibility"; runtime: string | null | undefined }
  | { phase: "decision"; member: RigSpecPodMember; retainedIdentity: { agentRef: string | null; profile: string | null }; facts: ApplySeatSpecFacts };
type ApplySeatSpecEligibility = { ok: false } | { ok: true; claude: boolean; identityOnly: boolean };

/** Decide whether a seat supports applying a spec, then decide its retained changes from supplied facts. */
export function decideApplySeatSpec(input: Extract<ApplySeatSpecInput, { phase: "eligibility" }>): ApplySeatSpecEligibility;
export function decideApplySeatSpec(input: Extract<ApplySeatSpecInput, { phase: "decision" }>): ApplySeatSpecDecision;
export function decideApplySeatSpec(input: ApplySeatSpecInput): ApplySeatSpecEligibility | ApplySeatSpecDecision {
  if (input.phase === "eligibility") {
    if (!isApplySpecIdentityRuntime(input.runtime)) return { ok: false };
    return { ok: true, claude: input.runtime === "claude-code", identityOnly: !hasRetainedSpecFields(input.runtime) };
  }
  let fields: RetainedFieldDiff[];
  let envAdded: string[] = [];
  let envRemoved: string[] = [];
  let retainedWrite: ApplySeatSpecDecision["retainedWrite"];
  if (input.facts.kind === "identity-only") {
    // Other surge seats, kernel Claude seats and identity-only runtimes keep their retained runtime fields.
    fields = [];
    retainedWrite = { runtime: "none" };
  } else if (input.facts.kind === "pi-env-only") {
    // A Pi surge seat inherits only env_passthrough; its other retained fields stay its own.
    const spec = [...(input.member.envPassthrough ?? [])];
    fields = [diffRetainedPiEnvPassthrough(input.facts.retained, spec)];
    ({ added: envAdded, removed: envRemoved } = envNameChanges(input.facts.retained, spec));
    retainedWrite = { runtime: "pi-env-only", envPassthrough: spec };
  } else if (input.facts.kind === "claude-code") {
    const spec = specClaudeFields(input.member, input.facts.retained);
    fields = diffRetainedClaudeFields(input.facts.retained, spec);
    retainedWrite = {
      runtime: "claude-code",
      fields: {
        remoteControl: spec.remoteControl,
        ...(spec.chrome !== undefined ? { chrome: spec.chrome } : {}),
        askInModal: spec.askInModal,
        codeMode: claudeCodeModeTriState(spec),
      },
    };
  } else {
    const { retained, unreadable } = input.facts;
    const spec = specRetainedFields(input.member);
    fields = diffRetainedPiFields(retained, spec).map((field) => unreadable.has(field.field) ? { ...field, retained: ["unreadable (damaged stored value)"], changed: true } : field);
    ({ added: envAdded, removed: envRemoved } = envNameChanges(retained.envPassthrough, spec.envPassthrough));
    retainedWrite = { runtime: "pi", fields: spec };
  }
  return { fields, identity: diffSeatIdentity(input.retainedIdentity, input.member), envAdded, envRemoved, retainedWrite };
}

type EnvMember = Pick<RigSpecPodMember, "runtime" | "envPassthrough">;
interface EnvSpec { pods: readonly { members: readonly EnvMember[] }[] }
type SetSeatEnvInput =
  | { phase: "validate"; names: readonly unknown[]; clear: boolean }
  | { phase: "decision"; names: string[]; member: EnvMember | null; spec: EnvSpec | null; readCurrent(): string[] };
type SetSeatEnvDecision =
  | { ok: false; scope: "member" | "rig_pi_union"; allowed: string[]; disallowed: string[] }
  | { ok: true; from: string[]; to: string[]; added: string[]; removed: string[]; changed: boolean };

/** Validate env names first, then authorize them against the trusted spec before reading retained names. */
export function decideSetSeatEnvPassthrough(input: Extract<SetSeatEnvInput, { phase: "validate" }>): ReturnType<typeof validateSeatEnvPassthroughNames>;
export function decideSetSeatEnvPassthrough(input: Extract<SetSeatEnvInput, { phase: "decision" }>): SetSeatEnvDecision;
export function decideSetSeatEnvPassthrough(input: SetSeatEnvInput): ReturnType<typeof validateSeatEnvPassthroughNames> | SetSeatEnvDecision {
  if (input.phase === "validate") return validateSeatEnvPassthroughNames(input.names, { clear: input.clear });
  if (input.names.length > 0) {
    if (!input.member || !input.spec) throw new Error("Trusted seat spec facts required for env passthrough");
    const allowed = allowedSeatEnvPassthroughNames(input.spec, input.member);
    const checked = checkSeatEnvPassthroughAllowed(input.names, allowed.names);
    if (!checked.ok) return { ok: false, scope: allowed.scope, allowed: allowed.names, disallowed: checked.disallowed };
  }
  const from = input.readCurrent();
  const to = input.names;
  const { added, removed } = envNameChanges(from, to);
  return { ok: true, from, to, added, removed, changed: JSON.stringify(from) !== JSON.stringify(to) };
}
