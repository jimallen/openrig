import type { CredentialFileReader } from "../credential-file.js";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { loadConfig, configPathFor, DEFAULT_CONFIG, type SlackConnectorConfig, type SlackConnectorFiles } from "./slack/config.js";
import { resolveSecret } from "./slack/secrets.js";
import { loadHumanRegistry, type HumanConnectorBinding, type HumanFragment, type HumanPrefs, type HumanRegistryFiles } from "./human-registry.js";
import { channelStateDigest, type ChannelOperation } from "./channel-operations.js";
import type { SettingsStore } from "../user-settings/ports.js";
import type { ProcessIdentity } from "../time-values.js";

export interface ConnectionAuditLog {
  /** The log opened for a bounded tail, or null when there is no log. Any other failure throws. */
  open(path: string): { tail(limit: number): { text: string; truncated: boolean }; close(): void } | null;
}

/** The Slack connector's configuration as read, the state of its source, the resolved tokens and the redactor that hides them. */
export interface ConnectionConfigurationRead {
  cfg: SlackConnectorConfig | null;
  configPath: string;
  configState: string;
  sourceState: "unavailable" | "available" | "missing" | "malformed";
  fields: string[];
  bot: string | null;
  app: string | null;
  secretsAvailable: boolean;
  text: (v: unknown) => string | null;
}

/** One registered human as the connections view shows it, keyed for the browser, with each connector binding; identifiers are redacted. */
export interface ConnectionHuman {
  browserKey: string; entityId: string; address: string; displayName: string | null; class: HumanFragment["class"]; away: boolean | null;
  deliveryClass: HumanPrefs["deliveryClass"]; availability: NonNullable<HumanPrefs["availability"]>; excluded: boolean | null;
  bindings: {
    browserKey: string; kind: HumanConnectorBinding["kind"]; ref: string | null; role: HumanConnectorBinding["role"]; handle: string | null;
    credentialReference: boolean;
  }[];
}

/** Passive evidence of the Slack connection: the instance settings, the configuration and its source, the running wire, the last
 *  verification, and the registered humans. */
export interface ConnectionsProjection {
  observedAt: string; home: string | null; pid: number; settingsSource: string | null;
  settings: { key: "host.name" | "workspace.root" | "workspace.operator_seat_name"; value: string | null; source: string }[];
  configSource: { state: string; path: string | null; sourceState: ConnectionConfigurationRead["sourceState"] };
  configuration: {
    enabled: boolean; channel: string | null; inboundDestination: string | null; outboundDestinations: (string | null)[];
    channelMap: { match: string | null; channel: string | null }[];
    postLevel: SlackConnectorConfig["minimumLevelThatPosts"]; interruptLevel: SlackConnectorConfig["minimumLevelThatInterrupts"];
    botToken: string; appToken: string;
  } | null;
  running: {
    state: string; activatedAt: string | null; outboundReady: boolean | null; inboundReady: boolean | null; inboundState: string;
    inboundDelivery: string | null; inboundEventsMissingSince: string | null; applied: string;
  };
  state: string;
  nextAction: string;
  verification: { state: string; at: string | null; actor: string | null };
  registry: { state: string; path: string | null };
  humans: ConnectionHuman[];
}

const CONTROL_CHARS = new RegExp(`[${String.fromCharCode(0x00)}-${String.fromCharCode(0x1f)}\\x7f]`, "g");

/** `credentialFiles` (workspaces-o9o.151) reads the Slack secrets env file under the credential rule. */
export function readConnectionConfiguration(home: string, credentialFiles: CredentialFileReader, env: Record<string, string | undefined>, slackFiles: SlackConnectorFiles): ConnectionConfigurationRead {
  let cfg: SlackConnectorConfig | null;
  const configPath = configPathFor(home);
  let configState = "unavailable";
  let sourceState: "available" | "missing" | "malformed" | "unavailable" = "unavailable";
  let fields: string[] = [];
  try {
    let bytes: string | null = null;
    // workspaces-o9o.160: under the credential rule (as loadConfig reads it); a refusal leaves the source "unavailable".
    const read = slackFiles.readOwnConfig(configPath);
    if (read.ok) bytes = read.content;
    else if (read.problem !== "missing") throw new Error(read.message);
    sourceState = bytes === null ? "missing" : "malformed";
    if (bytes !== null) {
      const raw: unknown = JSON.parse(bytes);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid config");
      fields = Object.keys(DEFAULT_CONFIG).filter((key) => Object.hasOwn(raw, key));
    }
    cfg = loadConfig(home, slackFiles);
    if (typeof cfg.enabled !== "boolean" || (cfg.channel !== null && typeof cfg.channel !== "string")
      || typeof cfg.inboundDestination !== "string" || !Array.isArray(cfg.outboundDestinations)
      || !cfg.outboundDestinations.every((x) => typeof x === "string")
      || typeof cfg.sourceLabel !== "string" || !Array.isArray(cfg.requiredScopes)
      || !cfg.requiredScopes.every((x) => typeof x === "string")
      || (cfg.secretsEnvFile !== null && typeof cfg.secretsEnvFile !== "string")) throw new Error("invalid config");
    configState = bytes === null ? "default" : "file";
    sourceState = bytes === null ? "missing" : "available";
  } catch { cfg = null; }
  let bot: string | null = null;
  let app: string | null = null;
  let secretsAvailable = true;
  try {
    bot = resolveSecret("SLACK_BOT_TOKEN", { envFile: cfg?.secretsEnvFile ?? undefined, credentialFiles, env });
    app = resolveSecret("SLACK_APP_TOKEN", { envFile: cfg?.secretsEnvFile ?? undefined, credentialFiles, env });
  } catch { secretsAvailable = false; }
  const text = (v: unknown): string | null => {
    if (typeof v !== "string") return null;
    let result = v;
    for (const value of [bot, app]) if (value) result = result.split(value).join("[redacted]");
    return result.replace(CONTROL_CHARS, " ");
  };
  return { cfg, configPath, configState, sourceState, fields, bot, app, secretsAvailable, text };
}

/** Passive evidence only. No provider client, queue writer, or service activation. */
export function connectionsProjection(audit: ConnectionAuditLog, humans: HumanRegistryFiles, credentialFiles: CredentialFileReader, slackFiles: SlackConnectorFiles, env: Record<string, string | undefined>, home: string, gateway: Record<string, unknown> | null, settings: SettingsStore | undefined,
  read: ConnectionConfigurationRead | undefined, identity: ProcessIdentity): ConnectionsProjection {
  const { cfg, configPath, configState, sourceState, bot, app, secretsAvailable, text } = read ?? readConnectionConfiguration(home, credentialFiles, env, slackFiles);
  const connector = gateway?.["connector"] as Record<string, unknown> | undefined;
  const inbound = connector?.["inbound"] as Record<string, unknown> | undefined;
  const configuration = cfg ? {
    enabled: cfg.enabled, channel: text(cfg.channel), inboundDestination: text(cfg.inboundDestination),
    outboundDestinations: cfg.outboundDestinations.map(text),
    // #192: the channel map, read-only.
    channelMap: (cfg.channelMap ?? []).map((e) => ({ match: text(e.match), channel: text(e.channel) })),
    postLevel: cfg.minimumLevelThatPosts, interruptLevel: cfg.minimumLevelThatInterrupts,
    botToken: secretsAvailable ? (bot ? "resolved" : "missing") : "unavailable",
    appToken: secretsAvailable ? (app ? "resolved" : "missing") : "unavailable",
  } : null;
  const digest = cfg ? channelStateDigest(cfg) : null;
  const applied = !digest || typeof connector?.["configurationDigest"] !== "string" ? "unverified"
    : connector["configurationDigest"] === digest ? "matching" : "changed";
  const verification = latestVerification(home, digest, audit);
  verification.actor = text(verification.actor);
  // Authored intent describes delivery only after the running wire confirms application.
  const state = !cfg || !secretsAvailable || !gateway ? "unavailable"
    : gateway["state"] === "failed" ? "failed" : gateway["state"] !== "active" ? "unavailable"
    : applied === "changed" ? "unapplied" : applied === "unverified" ? "unverified"
    : !cfg.enabled ? "disabled" : !bot || !cfg.channel ? "incomplete"
    : connector?.["outboundReady"] !== true ? "unverified"
    : verification.state === "failed" ? "failed" : verification.state === "indeterminate" ? "indeterminate"
    : "unverified"; // Even a successful dated check is not current external reachability.
  // OPR.0.6.0.5: no Slack app yet (neither token resolves) → create one from the shipped manifest first.
  const noSlackApp = !!cfg && secretsAvailable && !bot && !app;
  const nextAction = state !== "unavailable" && state !== "failed" && noSlackApp ? "rig slack manifest --url"
    : state === "disabled" ? "rig slack enable" : state === "incomplete" || !cfg ? "rig slack setup --help"
    : state === "unavailable" || state === "unapplied" || applied === "unverified" || gateway?.["state"] === "failed" ? "rig daemon logs"
    : "rig slack verify --json";
  let registry: ReturnType<typeof loadHumanRegistry>;
  try { registry = loadHumanRegistry(home, humans, { readOnly: true }); } catch { registry = { ok: false, error: "registry unavailable" }; }
  const instance = ["host.name", "workspace.root", "workspace.operator_seat_name"] as const;
  const browserKey = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);
  return {
    observedAt: new Date(identity.now()).toISOString(), home: text(home), pid: identity.pid,
    settingsSource: text(settings?.configPath),
    settings: instance.map((key) => {
      try {
        const r = settings?.resolveOne(key);
        return { key, value: text(r?.value), source: r?.source ?? "unavailable" };
      } catch { return { key, value: null, source: "unavailable" }; }
    }),
    configSource: { state: configState, path: text(configPath), sourceState }, configuration,
    running: { state: text(gateway?.["state"]) ?? "unavailable", activatedAt: text(gateway?.["activatedAt"]),
      outboundReady: typeof connector?.["outboundReady"] === "boolean" ? connector["outboundReady"] : null,
      inboundReady: typeof connector?.["inboundReady"] === "boolean" ? connector["inboundReady"] : null,
      inboundState: text(inbound?.["state"]) ?? "unverified",
      // Delivery health beside the socket state: an open socket is not proof that events arrive.
      inboundDelivery: text(inbound?.["delivery"]), inboundEventsMissingSince: text(inbound?.["eventsMissingSince"]), applied },
    state, nextAction, verification,
    registry: { state: registry.ok ? "available" : "unavailable", path: text(join(home, "gateway", "humans")) },
    humans: registry.ok ? registry.entities.map((h) => ({
      browserKey: browserKey(h.entityId),
      entityId: text(h.entityId) ?? "[withheld]", address: text(h.address) ?? "[withheld]", displayName: text(h.displayName), class: h.class, away: h.prefs.away ?? null,
      deliveryClass: h.prefs.deliveryClass, availability: h.prefs.availability ?? (h.prefs.away ? "away" : "available"),
      excluded: cfg ? cfg.outboundDestinations.length > 0 && !cfg.outboundDestinations.includes(h.address) : null,
      bindings: h.connectorBindings.map((b) => ({ browserKey: browserKey(JSON.stringify([b.kind, b.connectorRef, b.role, b.handle ?? null])),
        kind: b.kind, ref: text(b.connectorRef), role: b.role, handle: text(b.handle), credentialReference: Boolean(b.secretsRef) })),
    })) : [],
  };
}

/** Bounded tail of the EXISTING audit log; no second cache or freshness policy. */
function latestVerification(home: string, digest: string | null, audit: ConnectionAuditLog) {
  const empty = { state: "unverified", at: null as string | null, actor: null as string | null };
  const file = join(home, "state", "human-channel-operations.jsonl");
  let reader: ReturnType<ConnectionAuditLog["open"]> | undefined;
  try {
    reader = audit.open(file);
    if (reader === null) return empty;
    const tail = reader.tail(64 * 1024);
    const lines = tail.text.split("\n");
    if (tail.truncated) lines.shift();
    for (const line of lines.reverse()) {
      if (!line.trim()) continue;
      const r = JSON.parse(line) as Partial<ChannelOperation> | null;
      if (r?.action !== "verify" || r.subject !== "slack") continue;
      if (!digest || r.before?.digest !== digest) return { ...empty, state: "changed" };
      if (typeof r.at !== "string" || !Number.isFinite(Date.parse(r.at))) return { ...empty, state: "indeterminate" };
      return { state: r.effect !== "observed" ? "indeterminate" : r.after?.ready === true ? "ready-at-check"
        : r.after?.ready === false ? "failed" : "indeterminate", at: r.at,
        // Actor is an identity; reason/connector responses are deliberately omitted.
        actor: typeof r.actor === "string" ? r.actor.replace(CONTROL_CHARS, " ").slice(0, 120) : null };
    }
    return empty;
  } catch { return { ...empty, state: "indeterminate" }; }
  finally { reader?.close(); }
}
