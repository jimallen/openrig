// workspaces-j6qm U1: pure domain model for per-host runtime overlays in rig.yaml (`hosts:`).
// Zero I/O, zero node:* imports, zero better-sqlite3 imports.
import { RESERVED_HOST_IDS, validateHostRegistry } from "./hosts/hosts-registry-reader.js";
import { normalizeMcpServers, serializeMcpServer, type CodexMcpServers } from "./provider/codex/codex-mcp-servers.js";
import { normalizePiModelOverrides } from "./runner-vocabulary.js";
import { normalizePiSkills, type PiSkillOverride } from "./provider/pi/pi-skills.js";

/** Reserved host tokens that may never appear as a `hosts:` key or match a selector. */
export const RESERVED_SPEC_HOST_KEYS: ReadonlySet<string> = new Set([...RESERVED_HOST_IDS, "localhost"]);

/** Allowed keys inside each `hosts.<host>` mapping. */
export const HOST_BLOCK_KEYS: ReadonlySet<string> = new Set(["members"]);

/**
 * Closed allowlist of member fields that a per-host overlay may override.
 * Persona, governance, and topology keys (`id`, `agent_ref`, `profile`, `permission_policy`,
 * `ask_in_modal`, `startup`, `edges`, `pods`, `restore_policy`, `compaction_strategy`,
 * `mechanic`, `role`, `starter_ref`, `cwd`, etc.) stay invariant across hosts.
 */
export const HOST_OVERRIDE_MEMBER_KEYS: ReadonlySet<string> = new Set([
  "runtime",
  "model",
  "effort",
  "codex_config_profile",
  "env_passthrough",
  "model_overrides",
  "pi",
  "remote_control",
  "code_mode",
  "claude_config_dir",
  "mcp_servers",
]);

/**
 * Runtime-coupled member fields stripped clean-slate from the base member whenever
 * a host overlay changes `runtime` (`override.runtime !== base.runtime`).
 */
export const RUNTIME_SCOPED_MEMBER_KEYS: ReadonlySet<string> = new Set([
  "model",
  "effort",
  "codex_config_profile",
  "env_passthrough",
  "model_overrides",
  "pi",
  "remote_control",
  "chrome",
  "code_mode",
  "claude_config_dir",
  "mcp_servers",
]);

export interface RigSpecHostMemberOverride {
  runtime?: string;
  model?: string | null;
  effort?: string | null;
  codexConfigProfile?: string | null;
  envPassthrough?: string[] | null;
  modelOverrides?: Record<string, Record<string, { contextWindow: number }>> | null;
  pi?: { linkOperatorModels?: boolean; skills?: readonly PiSkillOverride[] | null } | null;
  remoteControl?: boolean | null;
  codeMode?: boolean | null;
  claudeConfigDir?: string | null;
  mcpServers?: CodexMcpServers | null;
}

export interface RigSpecHostOverlay {
  members: Record<string, RigSpecHostMemberOverride>;
}

export type RigSpecHostsMap = Record<string, RigSpecHostOverlay>;

export interface SpecHostSelector {
  /** Operator-configured `host.name` (reserved tokens like `"localhost"` are ignored). */
  hostName?: string | null;
  /** Daemon durable `self_host_identity.host_id` (reserved tokens are ignored). */
  selfHostId?: string | null;
}

/** Outbound port supplied by the composition root to resolve this host's spec-overlay selector. */
export type SpecHostSelectorResolver = () => SpecHostSelector;

export type HostOverlaySelection =
  | {
      ok: true;
      raw: Record<string, unknown>;
      matchedHost: string | null;
    }
  | {
      ok: false;
      error: "spec_host_ambiguous";
      candidates: readonly [string, string];
      message: string;
    }
  | {
      ok: false;
      error: "spec_host_identity_unavailable";
      message: string;
    };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** True when `hostKey` (trimmed, case-insensitive) is a reserved/display token. */
export function isReservedSpecHostKey(hostKey: string): boolean {
  return RESERVED_SPEC_HOST_KEYS.has(hostKey.trim().toLowerCase());
}

/**
 * Validate a host key under `rig.yaml` `hosts:` using the same non-reserved and
 * registry-id rules as `validateHostRegistry` + `RESERVED_SELF_HOST_SEEDS`.
 * Returns `null` when valid, or an error detail string when invalid.
 */
export function validateSpecHostKey(hostKey: string): string | null {
  if (hostKey.length === 0 || hostKey.trim() !== hostKey) {
    return `host key ${JSON.stringify(hostKey)} must be a non-empty string with no surrounding whitespace`;
  }
  if (isReservedSpecHostKey(hostKey)) {
    return `host key "${hostKey}" is reserved (reserved: ${[...RESERVED_SPEC_HOST_KEYS].sort().join(", ")})`;
  }
  const probe = validateHostRegistry(
    { hosts: [{ id: hostKey, transport: "ssh", target: "spec-host-probe" }] },
    "<rigspec-hosts>",
  );
  if (!probe.ok) {
    return `host key "${hostKey}" is not a valid host id — allowed: letters, digits, dot, underscore, dash (starting with a letter or digit)`;
  }
  return null;
}

/**
 * Normalize a selector candidate (`host.name` or `selfHostId`): trims whitespace
 * and ignores empty or reserved tokens (e.g. `"localhost"`, `"local"`, `"host"`, `"kernel"`).
 */
export function normalizeSelectableHostKey(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || isReservedSpecHostKey(trimmed)) return null;
  return trimmed;
}

/**
 * Merge a validated/allowlisted host member override onto a base raw member without mutating either.
 * - Runtime switch (`override.runtime !== undefined && override.runtime !== base.runtime`):
 *   strips all `RUNTIME_SCOPED_MEMBER_KEYS` from the base member before applying override keys.
 * - Same or omitted runtime: preserves base fields and merges override keys.
 * - Explicit `null` on an optional override key deletes that field; `runtime: null` is preserved
 *   so schema validation rejects it instead of silently keeping the base runtime.
 */
export function mergeHostMemberOverride(
  baseMember: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  let effective: Record<string, unknown> = { ...baseMember };
  const hasOverrideRuntime = Object.prototype.hasOwnProperty.call(override, "runtime") && override["runtime"] !== undefined;
  const runtimeChanged = hasOverrideRuntime && override["runtime"] !== baseMember["runtime"];
  const effectiveRuntime = hasOverrideRuntime ? override["runtime"] : baseMember["runtime"];
  if (runtimeChanged) {
    const scopedKeys: ReadonlySet<string> = new Set(RUNTIME_SCOPED_MEMBER_KEYS);
    effective = Object.fromEntries(Object.entries(effective).filter(([key]) => !scopedKeys.has(key)));
  }
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    if (value === null && key !== "runtime") {
      effective = Object.fromEntries(Object.entries(effective).filter(([name]) => name !== key));
      continue;
    }
    if (key === "pi" && isPlainRecord(value)) {
      const mergedPi: Record<string, unknown> = isPlainRecord(effective["pi"]) ? { ...effective["pi"] } : {};
      for (const [subKey, subVal] of Object.entries(value)) {
        if (subVal === undefined) continue;
        if (subKey === "skills" && subVal === null && effectiveRuntime === "pi") {
          delete mergedPi["skills"];
          continue;
        }
        mergedPi[subKey] = subVal;
      }
      if (Object.keys(mergedPi).length === 0) {
        delete effective["pi"];
      } else {
        effective["pi"] = mergedPi;
      }
      continue;
    }
    effective[key] = value;
  }
  return effective;
}

/**
 * Return a non-mutated copy of `raw` with `hosts[hostKey].members` applied onto matching
 * `pods[].members[]` entries. Unknown keys in an override are ignored here (validation rejects them).
 */
export function applyHostOverlayToRaw(
  raw: Record<string, unknown>,
  hostKey: string,
): Record<string, unknown> {
  const rawHosts = raw["hosts"];
  if (!isPlainRecord(rawHosts) || !Object.prototype.hasOwnProperty.call(rawHosts, hostKey)) {
    return { ...raw };
  }
  const hostBlock = rawHosts[hostKey];
  if (!isPlainRecord(hostBlock)) return { ...raw };
  const rawMembers = hostBlock["members"];
  if (!isPlainRecord(rawMembers)) return { ...raw };

  const rawPods = raw["pods"];
  if (!Array.isArray(rawPods)) return { ...raw };

  const effectivePods: unknown[] = rawPods.map((pod: unknown): unknown => {
    if (!isPlainRecord(pod)) return pod;
    const podId = pod["id"];
    const members = pod["members"];
    if (typeof podId !== "string" || !Array.isArray(members)) return { ...pod };

    const effectiveMembers: unknown[] = members.map((member: unknown): unknown => {
      if (!isPlainRecord(member)) return member;
      const memberId = member["id"];
      if (typeof memberId !== "string") return { ...member };
      const target = `${podId}.${memberId}`;
      if (!Object.prototype.hasOwnProperty.call(rawMembers, target)) return { ...member };
      const override = rawMembers[target];
      if (!isPlainRecord(override)) return { ...member };
      const allowlisted: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(override)) {
        if (HOST_OVERRIDE_MEMBER_KEYS.has(k)) allowlisted[k] = v;
      }
      return mergeHostMemberOverride(member, allowlisted);
    });
    return { ...pod, members: effectiveMembers };
  });

  return { ...raw, pods: effectivePods };
}

/**
 * Select and materialize the matching host overlay for `selector` without normalizing.
 * Fails closed with `spec_host_ambiguous` when both `hostName` and `selfHostId` match
 * DIFFERENT keys in `hosts:`.
 */
export function selectSpecHostOverlay(
  raw: Record<string, unknown>,
  selector: SpecHostSelector,
): HostOverlaySelection {
  const rawHosts = raw["hosts"];
  if (!isPlainRecord(rawHosts) || Object.keys(rawHosts).length === 0) {
    return { ok: true, raw: { ...raw }, matchedHost: null };
  }

  const hostName = normalizeSelectableHostKey(selector.hostName);
  const selfHostId = normalizeSelectableHostKey(selector.selfHostId);

  if (hostName === null && selfHostId === null) {
    return {
      ok: false,
      error: "spec_host_identity_unavailable",
      message: "Cannot select rig spec host overlay: spec declares hosts: but this daemon has no readable host identity (both host.name and self_host_identity are absent or reserved). Refusing to fall back to the base spec.",
    };
  }

  const hostNameMatched = hostName !== null && Object.prototype.hasOwnProperty.call(rawHosts, hostName) ? hostName : null;
  const selfHostMatched = selfHostId !== null && Object.prototype.hasOwnProperty.call(rawHosts, selfHostId) ? selfHostId : null;

  if (hostNameMatched !== null && selfHostMatched !== null && hostNameMatched !== selfHostMatched) {
    return {
      ok: false,
      error: "spec_host_ambiguous",
      candidates: [hostNameMatched, selfHostMatched],
      message: `Ambiguous rig spec host overlay: host.name "${hostNameMatched}" and self_host_identity "${selfHostMatched}" both match distinct entries under hosts:. Refusing to guess; align host.name or remove one host entry.`,
    };
  }

  const matchedHost = hostNameMatched ?? selfHostMatched;
  if (matchedHost === null) {
    return { ok: true, raw: { ...raw }, matchedHost: null };
  }

  return {
    ok: true,
    raw: applyHostOverlayToRaw(raw, matchedHost),
    matchedHost,
  };
}

/** Normalize a validated `raw["hosts"]` mapping into the typed `RigSpecHostsMap` for `RigSpec.hosts`. */
export function normalizeRigSpecHosts(rawHosts: unknown): RigSpecHostsMap | undefined {
  if (!isPlainRecord(rawHosts)) return undefined;
  const result: RigSpecHostsMap = {};
  for (const [hostKey, hostBlock] of Object.entries(rawHosts)) {
    if (!isPlainRecord(hostBlock)) continue;
    const rawMembers = hostBlock["members"];
    if (!isPlainRecord(rawMembers)) continue;
    const members: Record<string, RigSpecHostMemberOverride> = {};
    for (const [target, rawOverride] of Object.entries(rawMembers)) {
      if (!isPlainRecord(rawOverride)) continue;
      members[target] = normalizeHostMemberOverride(rawOverride);
    }
    result[hostKey] = { members };
  }
  return result;
}

function normalizeHostMemberOverride(raw: Record<string, unknown>): RigSpecHostMemberOverride {
  const out: RigSpecHostMemberOverride = {};
  if (typeof raw["runtime"] === "string") out.runtime = raw["runtime"];
  if (raw["model"] === null) out.model = null;
  else if (typeof raw["model"] === "string") out.model = raw["model"];

  if (raw["effort"] === null) out.effort = null;
  else if (typeof raw["effort"] === "string" && raw["effort"].trim()) out.effort = raw["effort"].trim();

  if (raw["codex_config_profile"] === null) out.codexConfigProfile = null;
  else if (typeof raw["codex_config_profile"] === "string") out.codexConfigProfile = raw["codex_config_profile"];

  if (raw["env_passthrough"] === null) out.envPassthrough = null;
  else if (Array.isArray(raw["env_passthrough"])) {
    const names = raw["env_passthrough"].filter((v): v is string => typeof v === "string");
    out.envPassthrough = [...names];
  }

  if (raw["model_overrides"] === null) out.modelOverrides = null;
  else if (raw["model_overrides"] !== undefined) {
    const normalized = normalizePiModelOverrides(raw["model_overrides"]);
    if (normalized) out.modelOverrides = normalized;
  }

  if (raw["pi"] === null) out.pi = null;
  else if (isPlainRecord(raw["pi"])) {
    const link = raw["pi"]["link_operator_models"];
    const rawSkills = raw["pi"]["skills"];
    const piOut: { linkOperatorModels?: boolean; skills?: readonly PiSkillOverride[] | null } = {};
    if (typeof link === "boolean") piOut.linkOperatorModels = link;
    if (rawSkills === null) piOut.skills = null;
    else if (rawSkills !== undefined) {
      const normalized = normalizePiSkills(rawSkills);
      if (normalized) piOut.skills = normalized;
    }
    out.pi = piOut;
  }

  if (raw["remote_control"] === null) out.remoteControl = null;
  else if (typeof raw["remote_control"] === "boolean") out.remoteControl = raw["remote_control"];

  if (raw["code_mode"] === null) out.codeMode = null;
  else if (typeof raw["code_mode"] === "boolean") out.codeMode = raw["code_mode"];

  if (raw["claude_config_dir"] === null) out.claudeConfigDir = null;
  else if (typeof raw["claude_config_dir"] === "string") out.claudeConfigDir = raw["claude_config_dir"];

  if (raw["mcp_servers"] === null) out.mcpServers = null;
  else if (raw["mcp_servers"] !== undefined) {
    const normalized = normalizeMcpServers(raw["mcp_servers"]);
    if (normalized) out.mcpServers = normalized;
  }

  return out;
}

/** Serialize typed `RigSpec.hosts` back into YAML-ready raw structure (lossless round-trip). */
export function serializeRigSpecHosts(hosts: RigSpecHostsMap): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [hostKey, overlay] of Object.entries(hosts)) {
    const members: Record<string, unknown> = {};
    for (const [target, override] of Object.entries(overlay.members)) {
      const m: Record<string, unknown> = {};
      if (override.runtime !== undefined) m["runtime"] = override.runtime;
      if (override.model !== undefined) m["model"] = override.model;
      if (override.effort !== undefined) m["effort"] = override.effort;
      if (override.codexConfigProfile !== undefined) m["codex_config_profile"] = override.codexConfigProfile;
      if (override.envPassthrough !== undefined) {
        m["env_passthrough"] = override.envPassthrough === null ? null : [...override.envPassthrough];
      }
      if (override.modelOverrides !== undefined) {
        m["model_overrides"] = override.modelOverrides === null ? null : structuredClone(override.modelOverrides);
      }
      if (override.pi !== undefined) {
        if (override.pi === null) {
          m["pi"] = null;
        } else {
          const piObj: Record<string, unknown> = {};
          if (override.pi.linkOperatorModels !== undefined) {
            piObj["link_operator_models"] = override.pi.linkOperatorModels;
          }
          if (override.pi.skills !== undefined) {
            piObj["skills"] = override.pi.skills === null ? null : [...override.pi.skills];
          }
          m["pi"] = piObj;
        }
      }
      if (override.remoteControl !== undefined) m["remote_control"] = override.remoteControl;
      if (override.codeMode !== undefined) m["code_mode"] = override.codeMode;
      if (override.claudeConfigDir !== undefined) m["claude_config_dir"] = override.claudeConfigDir;
      if (override.mcpServers !== undefined) {
        m["mcp_servers"] = override.mcpServers === null
          ? null
          : Object.fromEntries(Object.entries(override.mcpServers).map(([name, def]) => [name, serializeMcpServer(def)]));
      }
      members[target] = m;
    }
    out[hostKey] = { members };
  }
  return out;
}
