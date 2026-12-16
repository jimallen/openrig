// OPR.0.4.6.MH1 FR-5/FR-6 — the daemon-side hosts-registry WRITE twin
// (arch B1 ruling, pins P1–P4).
//
// The browser surface cannot reach the CLI's fs code, so the dashboard
// add/pair path writes through THIS module — a deliberate VERBATIM MIRROR
// of packages/cli/src/host-registry.ts addHostEntry, byte-parity-pinned
// by packages/daemon/test/hosts-add-pair-routes.test.ts (same entries in
// → identical yaml bytes out; P3) and sharing the reader twin's
// validateHostRegistry (identical validation: reserved ids, duplicate ids
// — P3; since workspaces-06u5 no bearer pointer). The reader module stays READ-ONLY
// FOREVER; writes flow ONLY through the single parity-pinned write
// contract (CLI addHostEntry + this twin), reachable daemon-side solely
// via the narrow named add/pair routes (P1 — no generic registry-write
// route exists).
//
// Concurrency (P4): atomic tmp+rename, whole-file LAST-WRITE-WINS on a
// concurrent add — the ceiling is one operator-scale registry file; NO
// locking machinery by design. Two simultaneous adds may drop one entry;
// re-running the add re-converges (add-time validation = load-time
// validation, verbatim).

import type { CredentialFileReader } from "../credential-file.js";
import { stringify as stringifyYaml } from "yaml";
import {
  loadHostRegistry,
  validateHostRegistry,
  type HostEntry,
} from "./hosts-registry-reader.js";
import { transportHostUrl } from "./host-url-display.js";

export interface HostRegistryFileWriter {
  exists(path: string): boolean;
  writeAtomically(path: string, content: string): void;
}

/** The bearer pointers a host entry carried before workspaces-06u5. A new add refuses them; a load reads past them. */
export const LEGACY_BEARER_KEYS = ["bearer_env", "bearer_file"] as const;

export type AddHostResult =
  | { ok: true; path: string; entry: HostEntry }
  | { ok: false; error: string };

/** `credentialFiles` (workspaces-o9o.151) reads the existing registry under the credential rule. */
export function addHostEntry(
  credentialFiles: CredentialFileReader,
  rawEntry: Record<string, unknown>,
  path: string,
  writer: HostRegistryFileWriter,
): AddHostResult {
  // workspaces-06u5: hosts take no token, so a new entry may not name one (an old registry's pointers are read past).
  const legacy = LEGACY_BEARER_KEYS.find((k) => k in rawEntry);
  if (legacy) {
    return { ok: false, error: `'${legacy}' is no longer a host field: a host is added by its URL alone and no bearer is sent (workspaces-06u5). Nothing was written.` };
  }
  // Load what exists; a MISSING file is a valid starting point for `add`
  // (the verb exists so operators never hand-create the YAML), but a present-
  // but-invalid file is a loud error — never silently clobber operator state.
  let existing: HostEntry[] = [];
  if (writer.exists(path)) {
    const loaded = loadHostRegistry(credentialFiles, path);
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
  const entry = validated.registry.hosts[validated.registry.hosts.length - 1];
  if (!entry) {
    throw new Error(`addHostEntry: validated registry for ${path} is empty`);
  }

  try {
    writer.writeAtomically(path, stringifyYaml({ hosts: validated.registry.hosts.map((host) => host.transport === "http" ? { ...host, url: transportHostUrl(host) } : host) }));
  } catch (err) {
    return { ok: false, error: `failed to write host registry at ${path}: ${(err as Error).message}` };
  }
  return { ok: true, path, entry };
}
