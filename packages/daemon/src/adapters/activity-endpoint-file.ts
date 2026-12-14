// activity-endpoint-file.ts — the file behind the self-provisioned activity-hook endpoint (OPR.0.4.3.28 B2/B3), moved out of
// domain/activity-endpoint.ts and put under the credential rule (workspaces-o9o.151):
//
// - <state>/activity-endpoint.json : the {baseUrl} snapshot the relay's file-discovery fallback reads (B3). Its baseUrl decides
//   where a seat sends its reports, so it is written to a fresh O_EXCL temp file and renamed into place (a rename replaces a
//   planted link, it never writes through it) and read only as a plain file of ours with no group/other bits.
//
// workspaces-06u5 (decision D3): the activity hook token is deleted. The daemon trusts a report by the address it came from, so the
// file carries no token and none is made; a token an older daemon wrote into it, or into <state>/activity-hook-token, is ignored.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import nodePath from "node:path";
import { ACTIVITY_ENDPOINT_POLICY } from "../domain/credential-file.js";
import { ACTIVITY_ENDPOINT_FILE } from "../domain/activity-endpoint.js";
import { readCredentialFile } from "./node-credential-file-reader.js";

const NEW_SECRET_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;

/** Write `data` to `path`, which must not exist yet (O_EXCL, no link followed), at 0600. Throws EEXIST when it does. */
function createSecretFile(path: string, data: string): void {
  const fd = fs.openSync(path, NEW_SECRET_FLAGS, 0o600);
  try { fs.writeSync(fd, data); } finally { fs.closeSync(fd); }
}

/** Replace `path` with a plain 0600 file holding `data`: a fresh temp file beside it, then rename over the name. */
function replaceSecretFile(path: string, data: string): void {
  const tmp = `${path}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`;
  createSecretFile(tmp, data);
  try {
    fs.renameSync(tmp, path);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** Snapshot {baseUrl} to activity-endpoint.json for the relay's file-discovery fallback (B3). Best-effort. */
export function writeActivityEndpointFile(stateDir: string, endpoint: { baseUrl: string }): void {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    replaceSecretFile(nodePath.join(stateDir, ACTIVITY_ENDPOINT_FILE), JSON.stringify({ baseUrl: endpoint.baseUrl }));
  } catch {
    // best-effort — reconcile/restored seats simply won't get file-discovery.
  }
}

/** The {baseUrl} snapshot, or null when absent, malformed, or refused by the rule. */
export function readActivityEndpointFile(stateDir: string): { baseUrl: string } | null {
  return parseActivityEndpoint(readCredentialFile(nodePath.join(stateDir, ACTIVITY_ENDPOINT_FILE), ACTIVITY_ENDPOINT_POLICY));
}

/**
 * The fallback the Pi and stub runners use: <home>/activity-endpoint.json under the rule, as {baseUrl?}. A refused or malformed file
 * gives nothing, so only the environment is used.
 */
export function readActivityEndpointFallback(home: string): { baseUrl?: string } {
  const read = readCredentialFile(nodePath.join(home, ACTIVITY_ENDPOINT_FILE), ACTIVITY_ENDPOINT_POLICY);
  if (!read.ok) return {};
  try {
    const parsed = JSON.parse(read.content) as { baseUrl?: unknown };
    return typeof parsed.baseUrl === "string" ? { baseUrl: parsed.baseUrl } : {};
  } catch {
    return {};
  }
}

function parseActivityEndpoint(read: ReturnType<typeof readCredentialFile>): { baseUrl: string } | null {
  if (!read.ok) return null;
  try {
    const parsed = JSON.parse(read.content) as { baseUrl?: unknown };
    if (typeof parsed.baseUrl === "string" && parsed.baseUrl.length > 0) return { baseUrl: parsed.baseUrl };
  } catch {
    // malformed
  }
  return null;
}
