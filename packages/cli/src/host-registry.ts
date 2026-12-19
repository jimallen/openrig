import { existsSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { getDefaultOpenRigPath } from "./openrig-compat.js";
import { VIRTUAL_DOMAIN_TOKENS } from "./session-name.js";
import type { FailedStep } from "./cross-host-types.js";
import { HOSTS_REGISTRY_POLICY, readCredentialFile } from "@openrig/daemon/credential-file";
import { displayHostUrl, publicHostEntry } from "@openrig/daemon/host-url-display";
import { transportHostUrl } from "@openrig/daemon/host-url-transport";

export { displayHostUrl } from "@openrig/daemon/host-url-display";

export type { FailedStep };

export function classifyHttpFailedStep(status: number, body?: { error?: string }): FailedStep;
export function classifyHttpFailedStep(status: number): FailedStep {
  if (status >= 200 && status < 300) return "none";
  if (status === 401 || status === 403) return "permission-gate";
  if (status >= 400 && status < 600) return "remote-command-failed";
  return "remote-daemon-unreachable";
}

export function classifyHttpError(err: unknown): FailedStep;
export function classifyHttpError(): FailedStep {
  return "remote-daemon-unreachable";
}

export interface SshHostEntry {
  id: string;
  /**
   * The observed, immutable self-id of the host this entry points at — the JOIN KEY.
   *
   * `id` is MY label for that machine; `hostId` is what that machine calls itself and stamps into
   * every envelope it sends. Optional because every entry that exists today predates the field:
   * absent means "never learned", which resolves exactly as it does now. Nothing populates this
   * automatically in this slice.
   */
  hostId?: string | undefined;
  transport: "ssh";
  target: string;
  user?: string;
  notes?: string;
}

export interface HttpHostEntry {
  id: string;
  /** The observed self-id of the host this entry points at — the join key. See SshHostEntry.hostId. */
  hostId?: string | undefined;
  transport: "http";
  url: string;
  notes?: string;
}

export type HostEntry = SshHostEntry | HttpHostEntry;

export interface HostRegistry {
  hosts: HostEntry[];
}

export type HostRegistryLoadResult =
  | { ok: true; registry: HostRegistry }
  | { ok: false; error: string };

export type HostResolution =
  | { ok: true; host: HostEntry }
  | { ok: false; error: string };

// OPR.0.4.6.MH1 FR-7 — reserved host ids (the cheap collision guard,
// arch rail 4): `kernel` and `host` are lexically claimed by the
// human-seat regex family (`@(kernel|host)$` — a host id reusing them
// would make host-qualified surfaces ambiguous with human-seat
// classification), and `local` is the shipped LOCAL_HOST_ID constant
// (a registered remote named "local" would shadow the local host in
// every selection/fan-out surface). Rejected at add/pair AND surfaced
// as a load-time finding on pre-existing files (fail loud, never
// silent). Mirrored verbatim in the daemon reader twin (parity test).
//
// M1 A1 — the virtual-domain tokens (VIRTUAL_DOMAIN_TOKENS, the A2 closed set = ONE
// source of truth) join the reserved host ids: a host registered `external` would make
// the `<local>@external` virtual-domain classification ambiguous (X@Y@external). The
// rig-name mint gate reserves the SAME tokens for the rig namespace (rigspec-preflight).
export const RESERVED_HOST_IDS: Set<string> = new Set(["kernel", "host", "local", ...VIRTUAL_DOMAIN_TOKENS]);

const KNOWN_TRANSPORTS = new Set(["ssh", "http"]);

export function defaultHostRegistryPath(): string {
  return getDefaultOpenRigPath("hosts.yaml");
}

/**
 * Load and validate the host registry from disk. v0 file shape:
 *
 *     hosts:
 *       - id: remote-dev
 *         transport: ssh
 *         target: remote-dev.local
 *         user: your-username  # optional
 *         notes: "Tart VM"     # optional
 *
 * Operator-managed; v0 does NOT auto-write or auto-modify this file. A missing
 * file returns a clear error pointing at the canonical path.
 */
export function loadHostRegistry(path: string = defaultHostRegistryPath()): HostRegistryLoadResult {
  // workspaces-o9o.151: under the registry rule (a plain file of ours that nobody else can change, capped).
  const read = readCredentialFile(path, HOSTS_REGISTRY_POLICY);
  if (!read.ok && read.problem === "missing") {
    return {
      ok: false,
      error: `host registry not found at ${path}. Create it with a 'hosts:' array; transport: ssh (target + user) or http (url).`,
    };
  }
  if (!read.ok) return { ok: false, error: `refusing to read the host registry: ${read.message}` };
  const raw = read.content;
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    return { ok: false, error: `failed to parse host registry YAML at ${path}: ${(err as Error).message}` };
  }
  return validateHostRegistry(parsed, path);
}

export function validateHostRegistry(parsed: unknown, sourcePath: string): HostRegistryLoadResult {
  if (parsed === null || typeof parsed !== "object") {
    return { ok: false, error: `host registry at ${sourcePath} must be a YAML object with a 'hosts' array` };
  }
  const obj = parsed as Record<string, unknown>;
  const hosts = obj["hosts"];
  if (!Array.isArray(hosts)) {
    return { ok: false, error: `host registry at ${sourcePath}: 'hosts' must be an array` };
  }

  const seenIds: Set<string> = new Set();
  const validated: HostEntry[] = [];
  for (let i = 0; i < hosts.length; i++) {
    const raw: unknown = hosts[i];
    const prefix = `host registry at ${sourcePath}: hosts[${String(i)}]`;
    if (raw === null || typeof raw !== "object") {
      return { ok: false, error: `${prefix}: must be an object with id/transport/target` };
    }
    const entry = raw as Record<string, unknown>;
    const id = entry["id"];
    if (typeof id !== "string" || id.trim() === "") {
      return { ok: false, error: `${prefix}.id: required non-empty string` };
    }
    if (seenIds.has(id)) {
      return { ok: false, error: `${prefix}.id: duplicate host id '${id}' (each host id must be unique within the registry)` };
    }
    if (RESERVED_HOST_IDS.has(id)) {
      return {
        ok: false,
        error: `${prefix}.id: '${id}' is a reserved host id (reserved set: ${[...RESERVED_HOST_IDS].sort().join(", ")}). 'kernel' and 'host' collide with human-seat session classification (@kernel/@host), and 'local' is the local host itself — pick a different id.`,
      };
    }
    // OPR.0.4.6.MH1 rev1-r2 B1 — host ids render in tables and once named
    // files (the pair verb's token file, deleted with pairing in
    // workspaces-06u5): path-bearing ids are still rejected at the registry
    // door, same home as reserved ids.
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
      return {
        ok: false,
        error: `${prefix}.id: '${id}' is not a valid host id — allowed: letters, digits, dot, underscore, dash (starting with a letter or digit). Path characters are not allowed.`,
      };
    }
    seenIds.add(id);
    const transport = entry["transport"];
    if (typeof transport !== "string" || !KNOWN_TRANSPORTS.has(transport)) {
      return {
        ok: false,
        error: `${prefix}.transport: must be one of ${[...KNOWN_TRANSPORTS].sort().join(", ")} (got ${JSON.stringify(transport)})`,
      };
    }
    const notes = entry["notes"];
    if (notes !== undefined && typeof notes !== "string") {
      return { ok: false, error: `${prefix}.notes: optional, but if present must be a string` };
    }
    // The join key is an id like any other, so it earns the SAME rules `id` already has — it can
    // reach a table and a path just as easily. The generated `host-XXXXXXXX` form passes them.
    const hostId = entry["hostId"];
    if (hostId !== undefined) {
      if (typeof hostId !== "string" || hostId.trim() === "") {
        return { ok: false, error: `${prefix}.hostId: optional, but if present must be a non-empty string` };
      }
      if (RESERVED_HOST_IDS.has(hostId)) {
        return {
          ok: false,
          error: `${prefix}.hostId: '${hostId}' is a reserved host id (reserved set: ${[...RESERVED_HOST_IDS].sort().join(", ")}) — a join key names a real machine's own identity and can never be one of these.`,
        };
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(hostId)) {
        return {
          ok: false,
          error: `${prefix}.hostId: '${hostId}' is not a valid host id — allowed: letters, digits, dot, underscore, dash (starting with a letter or digit).`,
        };
      }
    }

    if (transport === "ssh") {
      const target = entry["target"];
      if (typeof target !== "string" || target.trim() === "") {
        return { ok: false, error: `${prefix}.target: required non-empty string (an ssh target)` };
      }
      const user = entry["user"];
      if (user !== undefined && (typeof user !== "string" || user.trim() === "")) {
        return { ok: false, error: `${prefix}.user: optional, but if present must be a non-empty string` };
      }
      validated.push({
        id,
        ...(hostId !== undefined ? { hostId } : {}),
        transport: "ssh",
        target,
        ...(user !== undefined ? { user } : {}),
        ...(notes !== undefined ? { notes } : {}),
      });
    } else if (transport === "http") {
      const url = entry["url"];
      if (typeof url !== "string" || url.trim() === "") {
        return { ok: false, error: `${prefix}.url: required non-empty string (the remote daemon's base URL)` };
      }
      // workspaces-06u5 (Jim, 2026-12-03: "Trust the tailnet"): a host is reached by its URL alone and no bearer is sent.
      // A registry written before then may still carry bearer_env / bearer_file: they are read past and dropped (the
      // next add rewrites the file without them), so an old registry keeps loading. A new add refuses them (LEGACY_BEARER_KEYS).
      validated.push(publicHostEntry<HttpHostEntry>({
        id,
        ...(hostId !== undefined ? { hostId } : {}),
        transport: "http",
        url,
        ...(notes !== undefined ? { notes } : {}),
      }));
    }
  }
  return { ok: true, registry: { hosts: validated } };
}

/**
 * Resolve a host id against a loaded registry. Unknown id returns an error
 * naming the requested id and listing up to 10 known ids for discoverability.
 */
export function hostDisplayTarget(host: HostEntry): string {
  return host.transport === "ssh" ? host.target : displayHostUrl(host.url);
}

export function resolveHost(
  registry: HostRegistry,
  id: string,
  learnedBindings?: Record<string, { hostId: string }>,
): HostResolution {
  // alias -> id -> transport. The human alias is the intentional handle, so an `id` match is tried
  // across the WHOLE registry before any join key — that tiebreak is defined rather than accidental,
  // even though a collision with a random self-id is near-impossible. A registry-declared `hostId`
  // outranks a sidecar-learned binding for the same reason: the operator wrote it down.
  const match = registry.hosts.find((h) => h.id === id)
    ?? registry.hosts.find((h) => h.hostId === id)
    ?? (learnedBindings ? registry.hosts.find((h) => learnedBindings[h.id]?.hostId === id) : undefined);
  if (match) return { ok: true, host: publicHostEntry(match) };
  const knownIds = registry.hosts.map((h) => h.id).slice(0, 10);
  const idsHint = knownIds.length > 0
    ? ` Known host ids: ${knownIds.join(", ")}${registry.hosts.length > knownIds.length ? ` (+${String(registry.hosts.length - knownIds.length)} more)` : ""}.`
    : " (registry is empty)";
  return {
    ok: false,
    error: `unknown host id '${id}'.${idsHint}`,
  };
}

// ---------------------------------------------------------------------------
// OPR.0.4.4.13 FR-1 — the registry WRITE path (rig host add).
//
// ONE validation source: the candidate registry (existing entries + the new
// raw entry) is validated by the SAME validateHostRegistry the loader uses —
// add-time errors are load-time errors, verbatim (incl. duplicate ids,
// transport-appropriate fields; since workspaces-06u5 no bearer pointer).
// The standard path never
// hand-edits YAML; note: add REWRITES the file canonically (hand-authored
// comments are not preserved — hand-editing remains the path for exotica).
// ---------------------------------------------------------------------------

/**
 * P2 — hosts.yaml carries no secret; any secret-value-shaped field on an add
 * entry is rejected loudly BEFORE any read or write (workspaces-43k2.90 F233).
 */
export const SECRET_SHAPED_FIELDS = ["bearer_value", "bearer_token", "token", "secret", "password"] as const;
const SECRET_SHAPED_FIELD_SET: ReadonlySet<string> = new Set(SECRET_SHAPED_FIELDS);

/** The bearer pointers a host entry carried before workspaces-06u5. A new add refuses them; a load reads past them. */
export const LEGACY_BEARER_KEYS = ["bearer_env", "bearer_file"] as const;
const LEGACY_BEARER_KEY_SET: ReadonlySet<string> = new Set(LEGACY_BEARER_KEYS);

function findSecretShapedFieldIn(value: unknown, visited: Set<unknown>): string | undefined {
  if (typeof value !== "object" || value === null || visited.has(value)) return undefined;
  visited.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = findSecretShapedFieldIn(item, visited);
      if (nested) return nested;
    }
    return undefined;
  }
  const exact = SECRET_SHAPED_FIELDS.find((f) => Object.prototype.hasOwnProperty.call(value, f));
  if (exact) return exact;
  const ownKeys = Object.getOwnPropertyNames(value);
  const caseMatch = ownKeys.find((k) => SECRET_SHAPED_FIELD_SET.has(k.trim().toLowerCase()));
  if (caseMatch) return caseMatch.trim();
  for (const k of ownKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, k);
    if (descriptor && "value" in descriptor) {
      const nested = findSecretShapedFieldIn(descriptor.value, visited);
      if (nested) return nested;
    }
  }
  return undefined;
}

/** Find any secret-value-shaped key on a raw host entry (top-level or nested, case-insensitive). */
export function findSecretShapedField(rawEntry: Record<string, unknown>): string | undefined {
  return findSecretShapedFieldIn(rawEntry, new Set());
}

function findLegacyBearerKey(rawEntry: Record<string, unknown>): string | undefined {
  const exact = LEGACY_BEARER_KEYS.find((k) => Object.prototype.hasOwnProperty.call(rawEntry, k));
  if (exact) return exact;
  const caseMatch = Object.getOwnPropertyNames(rawEntry).find((k) => LEGACY_BEARER_KEY_SET.has(k.trim().toLowerCase()));
  return caseMatch ? caseMatch.trim() : undefined;
}

export type AddHostResult =
  | { ok: true; path: string; entry: HostEntry }
  | { ok: false; code?: "no_secret_values"; error: string };

/** OPR.0.4.6.MH1 (arch P3/P4): the CLI half of the ONE registry write
 *  contract — the daemon twin (packages/daemon/src/domain/hosts/
 *  hosts-registry-writer.ts) mirrors this verbatim, byte-parity-pinned by
 *  test. Concurrency ceiling (P4): atomic tmp+rename, whole-file
 *  LAST-WRITE-WINS on a concurrent add — one operator-scale registry
 *  file, NO locking machinery by design; a dropped concurrent entry
 *  re-converges by re-running the add. */
export function addHostEntry(rawEntry: Record<string, unknown>, path: string = defaultHostRegistryPath()): AddHostResult {
  if (Array.isArray(rawEntry)) {
    return { ok: false, error: "host entry must be an object" };
  }
  // P2 (workspaces-43k2.90 F233): refuse any secret-value-shaped field BEFORE any read or write.
  const secretField = findSecretShapedField(rawEntry);
  if (secretField) {
    return {
      ok: false,
      code: "no_secret_values",
      error: `field '${secretField}' looks like a secret VALUE — hosts.yaml carries no secrets (a host is added by its URL alone). Nothing was written.`,
    };
  }
  // workspaces-06u5: hosts take no token, so a new entry may not name one (an old registry's pointers are read past).
  const legacy = findLegacyBearerKey(rawEntry);
  if (legacy) {
    return { ok: false, error: `'${legacy}' is no longer a host field: a host is added by its URL alone and no bearer is sent (workspaces-06u5). Nothing was written.` };
  }
  // Load what exists; a MISSING file is a valid starting point for `add`
  // (the verb exists so operators never hand-create the YAML), but a present-
  // but-invalid file is a loud error — never silently clobber operator state.
  let existing: HostEntry[] = [];
  if (existsSync(path)) {
    const loaded = loadHostRegistry(path);
    if (!loaded.ok) {
      return { ok: false, error: `refusing to modify an invalid registry: ${loaded.error}` };
    }
    existing = loaded.registry.hosts.map((host) => host.transport === "http" ? { ...host, url: transportHostUrl(host) } : host);
  }

  const candidate = { hosts: [...existing, rawEntry] };
  const validated = validateHostRegistry(candidate, path);
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }
  const entry = validated.registry.hosts.at(-1);
  if (!entry) {
    throw new Error("Validated host registry unexpectedly contained no host entries");
  }

  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = join(dirname(path), `.hosts.yaml.tmp-${String(process.pid)}`);
    writeFileSync(tmp, stringifyYaml({ hosts: validated.registry.hosts.map((host) => host.transport === "http" ? { ...host, url: transportHostUrl(host) } : host) }), { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    return { ok: false, error: `failed to write host registry at ${path}: ${(err as Error).message}` };
  }
  return { ok: true, path, entry };
}
