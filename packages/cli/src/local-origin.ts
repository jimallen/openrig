import type Database from "better-sqlite3";
import { sqlite } from "./sqlite-binding.js";
import { readSelfHostIdentity } from "@openrig/daemon/self-host-identity";
import { resolveLocalDaemonDbPath } from "./local-db-path.js";
import { validateHostRegistry } from "./host-registry.js";

/** Read the boot-minted identity without requiring the local daemon or minting a replacement. */
export function readLocalOrigin(): string | undefined {
  let db: Database.Database | undefined;
  try {
    // workspaces-o9o.160, now shared (egy6.15): the origin goes out on every direct-endpoint request, so a launch record the credential rule
    // refuses gives no origin at all; only a missing one falls back to the configured default.
    const resolved = resolveLocalDaemonDbPath();
    if (!resolved.ok) return undefined;
    db = new (sqlite())(resolved.path, { readonly: true, fileMustExist: true, timeout: 100 });
    // workspaces-c09x: through the daemon's own adapter, so the record's SQL lives in one place.
    const id: unknown = readSelfHostIdentity(db)?.hostId;
    if (typeof id !== "string" || id === "localhost") return undefined;
    const valid = validateHostRegistry({ hosts: [{ id, transport: "ssh", target: "identity-validation" }] }, "<local-origin>");
    return valid.ok ? id : undefined;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}
