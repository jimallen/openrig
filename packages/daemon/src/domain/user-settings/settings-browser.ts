import type { HumanRegistryFiles } from "../gateway/ports.js";
import type { SlackConnectorFiles } from "../gateway/ports.js";
import { HOSTS_REGISTRY_POLICY, type CredentialFileReader } from "../credential-file.js";
import { createHash } from "node:crypto";
import { join, isAbsolute } from "node:path";
import { SETTINGS_VALID_KEYS, type SettingsStore, type ResolvedSetting } from "./settings-store.js";
import { connectionsProjection, readConnectionConfiguration, type ConnectionAuditLog } from "../gateway/ports.js";
import { DEFAULT_CONFIG } from "../gateway/ports.js";
import { projectionPath } from "../gateway/ports.js";
import { loadHostRegistry } from "../hosts/ports.js";
import { DEFAULT_HEALTH_POLICY, validateHealthPolicy } from "../health/ports.js";
import type { Clock, ProcessIdentity } from "../time-values.js";

type Value = string | number | boolean | null;
type State = "available" | "missing" | "malformed" | "unavailable";
type Kind = "scalar" | "text" | "path" | "identity" | "url" | "names" | "paths" | "withheld";
export interface BrowserEntry {
  key: string;
  group: "general" | "slack" | "people" | "hosts" | "health";
  value: Value;
  defaultValue: Value;
  defaultKnown: boolean;
  subject?: string;
  source: "env" | "file" | "default" | "unreported" | "unavailable";
  visibility: "shown" | "withheld" | "unavailable";
  reason: string | null;
  scope: string;
  application: string;
}
interface BrowserSource { id: string; state: State; path: string | null; detail: string; }

/** Names are presentation policy, never a second setting registry or resolver. */
const PATHS = new Set(["db.path", "transcripts.path", "workspace.root", "workspace.slices_root",
  "workspace.steering_path", "workspace.specs_root", "workspace.projects_root", "workspace.catalog_path",
  "topology.root", "context.root", "skills.root", "policies.claude_compaction.message_file_path", "pi.operator_login_dir"]);
const IDENTITIES = new Set(["daemon.host", "host.name", "host.selected", "context.system_world",
  "ui.timezone", "agents.advisor_session", "agents.operator_session", "workspace.operator_seat_name",
  "workflow.exception_routing", "policies.idle_gate_qitem.auto_register"]);
const INSTRUCTIONS = new Set(["policies.claude_compaction.pre_compact_instruction",
  "policies.claude_compaction.compact_instruction", "policies.claude_compaction.message_inline",
  "policies.claude_compaction.post_restore_audit_instruction", "policies.edg.allowed_commands"]);
function kindFor(key: string): Kind {
  if (PATHS.has(key)) return "path";
  if (IDENTITIES.has(key)) return "identity";
  if (INSTRUCTIONS.has(key)) return "withheld";
  if (key === "files.allowlist" || key === "progress.scan_roots") return "paths";
  if (key === "recovery.provider_auth_env_allowlist" || key === "policies.idle_gate_qitem.opt_in_sessions" || key === "identity.seat_credential.enforce") return "names";
  return "scalar";
}

/** Value/type policy first; credential and terminal-control checks are defense in depth.
 * Unknown objects and unreviewed strings are never serialized, even under an innocent key. */
function safeValue(value: unknown, kind: Kind, redact: (v: unknown) => string | null): { value: Value; reason: string | null } {
  const hidden = (reason: string) => ({ value: null, reason });
  if (value === null || value === undefined) return { value: null, reason: null };
  if (kind === "withheld") return hidden("Authored instruction contents withheld; inspect at the owning source.");
  if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
    return kind === "scalar" ? { value, reason: null } : hidden("Unexpected value type withheld.");
  }
  if (typeof value !== "string") return hidden("Unexpected value type withheld.");
  if (!value) return { value: "", reason: null };
  if (kind === "scalar") return hidden("Unreviewed string value withheld.");
  const unsafeControlRe = new RegExp(
    `[${String.fromCharCode(0x00)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}\\u202a-\\u202e\\u2066-\\u2069]`,
    "u",
  );
  if (unsafeControlRe.test(value) || redact(value) !== value || value.includes("[redacted]")
    || /(?:xox[baprs]-|xapp-|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16}|-----BEGIN [^-]*PRIVATE KEY|(?:bearer|password|secret|token)\s*[:=])/i.test(value)) {
    return hidden("Credential-bearing or unsafe text withheld.");
  }
  if (kind === "url") {
    try {
      const url = new URL(value);
      if (!["http:", "https:"].includes(url.protocol)) return hidden("Unsupported target URL withheld.");
      // Paths may contain opaque credentials too: show the address, never arbitrary URL components.
      return { value: url.origin, reason: url.username || url.password || url.search || url.hash || url.pathname !== "/"
        ? "URL credentials, path, query and fragment withheld." : null };
    } catch { return hidden("Invalid target URL withheld."); }
  }
  if (value.includes("://")) return hidden("URI contents withheld outside the target-address view.");
  if (kind === "path" && (!isAbsolute(value) && !value.startsWith("~/") && !/^[A-Za-z0-9_. /-]+$/.test(value))) {
    return hidden("Unrecognized path form withheld.");
  }
  if (kind === "path" && /[?#=]/.test(value)) return hidden("Potentially sensitive path components withheld.");
  if (kind === "identity" && !/^[A-Za-z0-9_.:@/+ -]*$/.test(value)) return hidden("Unexpected identity text withheld.");
  if (kind === "names" && !/^[A-Za-z0-9_.:@/, -]*$/.test(value)) return hidden("Unexpected name-list contents withheld.");
  if (kind === "paths" && !value.split(",").every((p) => /^[A-Za-z0-9_.-]+:(?:\/|~\/|\.\/)[^?=#]*$/.test(p.trim()))) {
    return hidden("Unexpected named-path contents withheld.");
  }
  return { value, reason: null };
}

export interface SettingsSourceFileResult { state: State; bytes: string | null }
export type SettingsSourceFileReader = (file: string) => SettingsSourceFileResult;

function application(key: string): string {
  if (key === "ui.terminal.max_live_terminals") return "Legacy web client; unset resolver value, consumer fallback 2. No TUI limit implied.";
  if (key === "workflow.exception_routing") return "Unset leaves routing to workflow/class/host precedence; running route unverified.";
  if (key === "ui.timezone") return "Daemon-instance value; TUI display timezone is client-local and selected at launch.";
  if (key.startsWith("snapshots.periodic.")) return "Selected when the snapshot scheduler starts; running scheduler unverified.";
  if (key === "retention.enabled") return "Selected at daemon startup; running sweeper unverified.";
  if (key.startsWith("retention.")) return "Read on the retention sweep; last applied value unverified.";
  if (key.startsWith("policies.claude_compaction.")) return "Read by the compaction policy consumer; running action unverified.";
  if (key.startsWith("policies.edg.")) return "Operator-owned EDG guarded_exec policy; checked at workflow validation and execution.";
  if (key === "terminal.status_bar" || key.startsWith("runtime.")) return "Future launch behavior; existing sessions not verified.";
  return "Resolved configuration; running application unverified.";
}

/** The settings browser's view: each setting with its source, and what the view deliberately leaves out. */
export interface SettingsBrowserView {
  observedAt: string; home: string | null; sources: BrowserSource[]; entries: BrowserEntry[]; exclusions: string[]; readOnly: boolean;
}

/** Additive safe view of existing owners. No mutation, host probe, provider call or repair. */
/** `credentialFiles` (workspaces-o9o.151) reads hosts.yaml under the credential rule. */
export function settingsBrowser(
  audit: ConnectionAuditLog,
  humans: HumanRegistryFiles,
  credentialFiles: CredentialFileReader,
  slackFiles: SlackConnectorFiles,
  env: Record<string, string | undefined>,
  store: SettingsStore,
  gateway: Record<string, unknown> | null,
  home: string,
  sourceFile: SettingsSourceFileReader,
  clock: Clock,
  identity: ProcessIdentity,
): SettingsBrowserView {
  const read = readConnectionConfiguration(home, credentialFiles, env, slackFiles);
  const redact = read.text;
  const entries: BrowserEntry[] = [];
  const sources: BrowserSource[] = [];
  const safePath = (path: string) => safeValue(path, "path", redact).value as string | null;
  function add(key: string, group: BrowserEntry["group"], value: unknown, defaultValue: unknown,
    source: BrowserEntry["source"], kind: Kind = "scalar", scope = "Displayed daemon instance",
    applied = "Configured only; running application unverified."): BrowserEntry {
    const v = safeValue(value, kind, redact);
    const d = safeValue(defaultValue, kind, redact);
    const entry: BrowserEntry = { key, group, value: v.value, defaultValue: d.value, defaultKnown: defaultValue !== undefined && !["people", "hosts"].includes(group), source,
      visibility: source === "unavailable" ? "unavailable" : v.value === null && v.reason ? "withheld" : "shown",
      reason: v.reason ?? d.reason, scope, application: applied };
    entries.push(entry);
    return entry;
  }
  const file = sourceFile(store.configPath);
  let generalState = file.state;
  let resolved: Record<string, ResolvedSetting> | null = null;
  try {
    if (file.bytes !== null) {
      const raw: unknown = JSON.parse(file.bytes);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid object");
    }
  } catch { generalState = "malformed"; }
  if (generalState !== "malformed" && generalState !== "unavailable") {
    try { resolved = store.resolveAllWithSource(); }
    catch { generalState = "unavailable"; }
  }
  sources.push({ id: "general", state: generalState, path: safePath(store.configPath),
    detail: "Environment > file > derived default. Exact winning variable and rejected-override warnings are not reported by the resolver." });
  for (const key of SETTINGS_VALID_KEYS) {
    const r = resolved?.[key];
    add(key, "general", r?.value, r?.defaultValue, r?.source ?? "unavailable", kindFor(key),
      key === "ui.terminal.max_live_terminals" ? "Legacy web client" : "Displayed daemon instance", application(key));
  }
  if (resolved) {
    for (const host of store.listFeedHostSubscriptions()) {
      const key = "feed.subscriptions." + host.hostId + ".enabled";
      const r = store.resolveFeedHostSubscription(key);
      if (r) add(key, "general", r.value, r.defaultValue, r.source);
    }
  }

  const c = connectionsProjection(audit, humans, credentialFiles, slackFiles, env, home, gateway, store, read, identity);
  sources.push({ id: "slack", state: read.sourceState, path: safePath(read.configPath),
    detail: c.configuration ? (c.configuration.enabled ? "Enabled" : "Disabled") + "; applied " + c.running.applied + "; external reach unverified."
      : "Configuration unavailable; no disabled/default success inferred." });
  const slackKinds = [
    ["enabled", "scalar"],
    ["inboundDestination", "identity"],
    ["outboundDestinations", "names"],
    ["sourceLabel", "text"],
    ["channel", "identity"],
    ["requiredScopes", "names"],
    ["minimumLevelThatPosts", "identity"],
    ["minimumLevelThatInterrupts", "identity"],
  ] as const satisfies readonly (readonly [keyof typeof DEFAULT_CONFIG, Kind])[];
  const flatten = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string") ? v.join(", ") : v;
  for (const [key, kind] of slackKinds) {
    add("slack." + key, "slack", read.cfg ? flatten(read.cfg[key]) : null, flatten(DEFAULT_CONFIG[key]),
      read.cfg ? read.fields.includes(key) ? "file" : "default" : "unavailable", kind);
  }
  // #192: the channel map as one read-only line, "match: channel" per entry.
  add("slack.channelMap", "slack", read.cfg && c.configuration ? c.configuration.channelMap.map((e) => `${e.match ?? "withheld"}: ${e.channel ?? "withheld"}`).join(", ") : null, "",
    read.cfg ? read.cfg.channelMap !== undefined ? "file" : "default" : "unavailable", "names");
  const credFileEntry = add("slack.credentialFile", "slack", read.cfg ? Boolean(read.cfg.secretsEnvFile) : null, false,
    read.cfg ? read.fields.includes("secretsEnvFile") ? "file" : "default" : "unavailable");
  credFileEntry.reason = "Credential file reference presence only; reference and contents withheld.";
  for (const name of ["botToken", "appToken"] as const) {
    const entry = add("slack." + name, "slack", c.configuration?.[name], null, c.configuration ? "unreported" : "unavailable", "identity");
    entry.defaultKnown = false;
    entry.reason = "Credential resolution presence only; values and provenance withheld.";
  }

  const humanPath = projectionPath(home);
  const humanFile = sourceFile(humanPath);
  sources.push({ id: "people", state: c.registry.state === "available" ? "available"
    : humanFile.state === "available" ? "malformed" : humanFile.state, path: safePath(humanPath),
    detail: "Read-only registry; canonical fragments own identity. Per-field defaults are not reported. Registration does not prove delivery." });
  const subjectKey = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16);
  for (const h of c.humans) {
    // Stable opaque keys preserve refresh selection without reflecting authored identity contents.
    const prefix = "people." + h.browserKey + ".";
    const subject = safeValue(h.displayName, "text", redact).value as string | null;
    for (const [key, value] of Object.entries({ entityId: h.entityId, address: h.address, displayName: h.displayName,
      class: h.class, deliveryClass: h.deliveryClass, availability: h.availability, away: h.away, excluded: h.excluded })) {
      const entry = add(prefix + key, "people", value, null, "file", key === "away" || key === "excluded" ? "scalar" : key === "displayName" ? "text" : "identity");
      entry.subject = subject ?? "Person";
    }
    h.bindings.forEach((b) => {
      for (const [key, value] of Object.entries(b)) {
        if (key === "browserKey") continue;
        const entry = add(prefix + "bindings." + b.browserKey + "." + key, "people", value, null, "file", key === "credentialReference" ? "scalar" : "identity");
        entry.subject = subject ?? "Person";
        if (key === "credentialReference") entry.reason = "Credential reference presence only; reference and contents withheld.";
      }
    });
  }

  const hostPath = join(home, "hosts.yaml");
  // workspaces-o9o.151: the registry's state comes from the credential rule, not a raw read: a file the rule refuses is
  // "unavailable" (never read), not "malformed".
  const hostRead = credentialFiles.read(hostPath, HOSTS_REGISTRY_POLICY);
  const hostFileState: State = hostRead.ok ? "available" : hostRead.problem === "missing" ? "missing" : "unavailable";
  const hosts = loadHostRegistry(credentialFiles, hostPath);
  sources.push({ id: "hosts", state: hosts.ok ? "available" : hostFileState === "available" ? "malformed" : hostFileState,
    path: safePath(hostPath), detail: "Authored registered targets only; no connection or readiness probe." });
  if (hosts.ok) hosts.registry.hosts.forEach((host) => {
    const prefix = "hosts." + subjectKey(host.id) + ".";
    // workspaces-06u5: an http host carries no bearer pointer any more, so there is no authentication reference to show.
    const optional = host.transport === "http" ? {} : { user: null };
    for (const [key, value] of Object.entries({ hostId: null, notes: null, ...optional, ...host })) {
      const entry = add(prefix + key, "hosts", value, null, "file",
        key === "notes" ? "withheld" : key === "url" ? "url" : "identity",
        "Registered target metadata; displayed instance owns this declaration");
      const hostSubject = safeValue(host.id, "identity", redact).value;
      entry.subject = typeof hostSubject === "string" ? hostSubject : "Target";
      if (key === "notes") entry.reason = "Free-form notes withheld.";
    }
  });

  const healthPath = join(home, "health", "policy.json");
  const healthFile = sourceFile(healthPath);
  let healthState = healthFile.state;
  let health: typeof DEFAULT_HEALTH_POLICY | null = null;
  try {
    if (healthFile.state === "missing") health = DEFAULT_HEALTH_POLICY;
    else if (healthFile.bytes !== null) health = validateHealthPolicy(JSON.parse(healthFile.bytes));
  } catch { healthState = "malformed"; }
  sources.push({ id: "health", state: healthState, path: safePath(healthPath),
    detail: "Validated health policy. Context-pressure settings are resolved separately; no evaluation or notification." });
  function policyLeaves(value: unknown, defaults: unknown, prefix = "health.policy") {
    if (defaults && typeof defaults === "object" && !Array.isArray(defaults)) {
      for (const [key, d] of Object.entries(defaults)) policyLeaves((value as Record<string, unknown> | null)?.[key], d, prefix + "." + key);
    } else {
      const flatten = (v: unknown) => Array.isArray(v) ? v.join(", ") : v;
      add(prefix, "health", flatten(value), flatten(defaults), health ? healthFile.state === "missing" ? "default" : "file" : "unavailable",
        typeof defaults === "string" || defaults === null || Array.isArray(defaults) ? "names" : "scalar");
    }
  }
  policyLeaves(health, DEFAULT_HEALTH_POLICY);
  return { observedAt: clock.now(), home: safePath(home), sources, entries,
    exclusions: [
      "Rig/project/workflow/seat declarations remain in their owning Specs and rig views.",
      "Provider credentials and private runtime files are outside CONFIG.",
      "Arbitrary unregistered JSON keys are unsupported.",
      "Slack queueUrl is unused; retired alertTag is not a supported control.",
      "Instruction bodies, free notes, credential contents and sensitive URL components are withheld.",
    ],
    readOnly: true };
}
