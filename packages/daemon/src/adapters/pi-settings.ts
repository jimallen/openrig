// workspaces-sgwi: reconcile a Pi seat's declared `pi.skills` into `<stateRoot>/<seat>/agent/settings.json`.
//
// Called at BOTH Pi seat provisioning (`PiRuntimeAdapter.project`) and Pi seat launch/resume
// (`pi-runner.ts` RPC mode and `preparePiTuiSeatAgentDir` TUI mode).
//
// Invariants (mirroring pi-model-overrides.ts):
// - If `skills` is undefined (the spec omits `pi.skills`): touch NOTHING in settings.json (do not create, read, or rewrite).
// - Never write through a symlinked seat dir, agent dir, or settings.json file (checked via agentDirRefusal + lstat).
// - Merge, never clobber: preserve EVERY other key (`packages`, `lastChangelogVersion`, `extensionChangelogVersions`,
//   and any unknown key) verbatim; only set `"skills"`.
// - Idempotent: when existing `settings.json` already holds the exact same `"skills"` array, do not rewrite.
// - Refuse comments/BOM/trailing commas, invalid JSON, non-object JSON root, or unsafe integers (> 2^53) instead of
//   silently dropping operator content.
// - Atomic write via exclusive temp file in `agentDir` (mode 0600, fsync, rename, fsyncDir, mode read-back).

import fs from "node:fs";
import nodePath from "node:path";
import { PI_SETTINGS_POLICY, type CredentialFileRead } from "../domain/credential-file.js";
import { normalizePiSkills, type PiSkillOverride } from "../domain/pi-skills.js";
import { readCredentialFile } from "./node-credential-file-reader.js";
import { agentDirRefusal, hasUnsafeInteger, type AgentDirRefusalWording } from "./pi-model-overrides.js";
import { parsePiModelsJson } from "./pi-readiness.js";

export const PI_SETTINGS_JSON_MAX_BYTES = 1024 * 1024;

export interface PiSettingsFs {
  readSettingsFile(p: string): CredentialFileRead;
  lstat(p: string): fs.Stats;
  realpath(p: string): string;
  fsyncDir(p: string): void;
  readlink(p: string): string;
  createExclusive(p: string, data: string): void;
  rename(from: string, to: string): void;
  unlink(p: string): void;
}

export const realPiSettingsFs: PiSettingsFs = {
  readSettingsFile: (p) => readCredentialFile(p, PI_SETTINGS_POLICY),
  lstat: (p) => fs.lstatSync(p),
  realpath: (p) => fs.realpathSync(p),
  fsyncDir: (p) => {
    const fd = fs.openSync(p, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  },
  readlink: (p) => fs.readlinkSync(p),
  createExclusive: (p, data) => {
    const fd = fs.openSync(p, "wx", 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } catch (err) {
      try { fs.closeSync(fd); } catch { /* already failing */ }
      try { fs.unlinkSync(p); } catch { /* clean up partial temp */ }
      throw err;
    }
    fs.closeSync(fd);
  },
  rename: (a, b) => fs.renameSync(a, b),
  unlink: (p) => fs.unlinkSync(p),
};

export type ApplyPiSkillsSettingsResult =
  | { ok: true; wrote: boolean; changed: boolean }
  | { ok: false; error: string };

const SETTINGS_WORDING: AgentDirRefusalWording = {
  noun: "pi.skills",
  verb: "write",
  symlinkTail: "so the pi.skills this seat declares cannot be reconciled into settings.json. Replace the link with a real directory, or remove pi.skills from the spec.",
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameStringArray(existing: unknown, wanted: readonly string[]): boolean {
  if (!Array.isArray(existing) || existing.length !== wanted.length) return false;
  for (let i = 0; i < wanted.length; i++) {
    if (existing[i] !== wanted[i]) return false;
  }
  return true;
}

export function applyPiSkillsSettings(opts: {
  stateRoot: string;
  agentDir: string;
  skills: readonly PiSkillOverride[] | undefined;
  fsOps?: PiSettingsFs;
  tempSuffix?: () => string;
}): ApplyPiSkillsSettingsResult {
  if (opts.skills === undefined) return { ok: true, wrote: false, changed: false };
  const wanted = normalizePiSkills(opts.skills);
  if (!wanted) {
    return { ok: false, error: "pi.skills is not valid (expected non-empty list of !glob, +path, -path entries); not touching settings.json" };
  }
  const io = opts.fsOps ?? realPiSettingsFs;
  const file = nodePath.join(opts.agentDir, "settings.json");
  const dirRefusal = agentDirRefusal(io, opts.stateRoot, opts.agentDir, SETTINGS_WORDING);
  if (dirRefusal) return { ok: false, error: dirRefusal };
  const refuse = (error: string): ApplyPiSkillsSettingsResult => ({ ok: false, error });

  let doc: Record<string, unknown> = {};
  let existed = false;
  let st: fs.Stats | undefined;
  try {
    st = io.lstat(file);
  } catch (err) {
    const code = err instanceof Error && "code" in err ? String(err.code) : "error";
    if (code !== "ENOENT") return refuse(`cannot inspect ${file}: ${code}; not writing pi.skills`);
  }

  if (st) {
    existed = true;
    if (st.isSymbolicLink()) {
      let target = "(unreadable)";
      try { target = io.readlink(file); } catch { /* message still names the file */ }
      return refuse(`${file} is a symlink (to ${target}); OpenRig never writes through a symlink, so pi.skills cannot be reconciled. Replace the link with this seat's own regular settings.json, or remove pi.skills from the spec.`);
    }
    if (!st.isFile()) return refuse(`${file} is not a regular file; OpenRig will not write pi.skills over it.`);
    if (st.size > PI_SETTINGS_JSON_MAX_BYTES) return refuse(`${file} is larger than ${PI_SETTINGS_JSON_MAX_BYTES} bytes; not rewriting it.`);
    const read = io.readSettingsFile(file);
    if (!read.ok) return refuse(`not writing pi.skills: ${read.message}`);
    const text = read.content;
    if (hasUnsafeInteger(text)) {
      return refuse(`${file} holds an integer beyond 2^53 (9007199254740991), which rewriting the file would round; OpenRig will not rewrite it.`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      let readable = true;
      try { parsePiModelsJson(text); } catch { readable = false; }
      return refuse(readable
        ? `${file} holds comments, a byte-order mark or trailing commas, which a rewrite would drop; make it plain JSON, or remove pi.skills from the spec.`
        : `${file} is not valid JSON; OpenRig will not overwrite it. Repair it, or remove pi.skills from the spec.`);
    }
    if (!isPlainRecord(parsed)) return refuse(`${file} is not a JSON object; OpenRig will not overwrite it.`);
    doc = parsed;
  }

  if (existed && sameStringArray(doc["skills"], wanted)) {
    return { ok: true, wrote: false, changed: false };
  }

  const nextDoc: Record<string, unknown> = { ...doc, skills: [...wanted] };
  const suffix = (opts.tempSuffix ?? (() => `${process.pid}.${Math.random().toString(36).slice(2, 10)}`))();
  const tmp = nodePath.join(opts.agentDir, `.settings.json.${suffix}.tmp`);
  try {
    io.createExclusive(tmp, `${JSON.stringify(nextDoc, null, 2)}\n`);
  } catch (err) {
    const code = err instanceof Error && "code" in err ? String(err.code) : "error";
    return refuse(`could not write ${file}: ${code}; the previous file ${existed ? "is unchanged" : "was not created"}`);
  }
  try {
    io.rename(tmp, file);
  } catch (err) {
    try { io.unlink(tmp); } catch { /* temp may not exist */ }
    const code = err instanceof Error && "code" in err ? String(err.code) : "error";
    return refuse(`could not write ${file}: ${code}; the previous file ${existed ? "is unchanged" : "was not created"}`);
  }
  try {
    io.fsyncDir(opts.agentDir);
  } catch (err) {
    const code = err instanceof Error && "code" in err ? String(err.code) : "error";
    return refuse(`replaced ${file} but could not fsync its directory (${code}); the new content is in place`);
  }
  let after: fs.Stats;
  try {
    after = io.lstat(file);
  } catch {
    return refuse(`wrote ${file} but cannot read it back`);
  }
  if (after.isSymbolicLink() || !after.isFile()) return refuse(`${file} is not a regular file after the write`);
  if ((after.mode & 0o777) !== 0o600) return refuse(`${file} has mode ${(after.mode & 0o777).toString(8)} after the write, not 600`);
  return { ok: true, wrote: true, changed: true };
}
