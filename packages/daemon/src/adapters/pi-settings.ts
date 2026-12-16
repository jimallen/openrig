// workspaces-sgwi: reconcile a Pi seat's declared `pi.skills` into BOTH:
//   1. `<stateRoot>/<seat>/agent/settings.json` (`applyPiSkillsSettings` — Pi 1.8.0 `userOverrides.skills`,
//      which filters `~/.agents/skills/` and `<agentDir>/skills/`), and
//   2. `<cwd>/.pi/settings.json` (`applyPiProjectSkillsSettings` — Pi 1.8.0 `projectOverrides.skills`,
//      verified in `@earendil-works/pi-coding-agent` dist/core/package-manager.js:751,764,2180-2224,
//      which filters `<cwd>/.pi/skills/`, `<cwd>/.agents/skills/`, and ancestor `.agents/skills/`).
//
// Decision on leftover `.workspaces/<seat>/.agents/skills/` copies (workspaces-sgwi B3):
//   PiRuntimeAdapter never writes `<cwd>/.agents/skills/` (those copies are written by CodexRuntimeAdapter
//   when a seat previously ran Codex, or live in ancestor `.agents/skills/` dirs). Deleting files in
//   `.agents/skills/` risks removing Codex/operator assets outside Pi's ownership; leaving them unfiltered
//   lets Pi 1.8.0 auto-discover them because `agent/settings.json` only governs user-scoped skills.
//   Therefore OpenRig leaves `.agents/skills/` untouched on disk AND reconciles the declared `pi.skills`
//   list into `<cwd>/.pi/settings.json` (preserving every other key verbatim) so Pi natively filters
//   both user-scoped and project/cwd-scoped skills under the single `pi.skills` declaration.
//
// Called at BOTH Pi seat provisioning (`PiRuntimeAdapter.project`) and Pi seat launch/resume
// (`PiRuntimeAdapter.launchHarness`, `PiResumeAdapter.resume`, `pi-runner.ts` RPC mode, and
// `preparePiTuiSeatAgentDir` TUI mode).
//
// Invariants (mirroring pi-model-overrides.ts):
// - If `skills` is undefined (the spec omits `pi.skills`): touch NOTHING in settings.json (do not create
//   `<cwd>/.pi`, do not read, or rewrite either file).
// - Never write through a symlinked seat dir, agent dir, cwd, `.pi` dir, or `settings.json` file.
// - Merge, never clobber: preserve EVERY other key (`packages`, `lastChangelogVersion`, `extensionChangelogVersions`,
//   and any unknown key) verbatim; only set `"skills"`.
// - Idempotent: when existing `settings.json` already holds the exact same `"skills"` array, do not rewrite.
// - Refuse comments/BOM/trailing commas, invalid JSON, non-object JSON root, or unsafe integers (> 2^53) instead of
//   silently dropping operator content.
// - Atomic write via exclusive temp file in the target dir (mode 0600, fsync, rename, fsyncDir, mode read-back).

import fs from "node:fs";
import nodePath from "node:path";
import { PI_SETTINGS_POLICY, type CredentialFileRead } from "../domain/credential-file.js";
import { normalizePiSkills, type PiSkillOverride } from "../domain/provider/pi/pi-skills.js";
import { readCredentialFile } from "./node-credential-file-reader.js";
import { agentDirRefusal, hasUnsafeInteger, type AgentDirRefusalWording } from "./pi-model-overrides.js";
import { parsePiModelsJson } from "./pi-readiness.js";

export const PI_SETTINGS_JSON_MAX_BYTES: number = 1024 * 1024;

export interface PiSettingsFs {
  readSettingsFile(p: string): CredentialFileRead;
  lstat(p: string): fs.Stats;
  realpath(p: string): string;
  fsyncDir(p: string): void;
  readlink(p: string): string;
  mkdirDir?(p: string): void;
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
  mkdirDir: (p) => { fs.mkdirSync(p, { mode: 0o700 }); },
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
  rename: (a, b) => { fs.renameSync(a, b); },
  unlink: (p) => { fs.unlinkSync(p); },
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

type PiSettingsFileInspection =
  | { ok: true; existed: boolean; doc: Record<string, unknown> }
  | { ok: false; error: string };

function inspectPiSkillsSettingsFile(
  io: PiSettingsFs,
  file: string,
): PiSettingsFileInspection {
  const refuse = (error: string): PiSettingsFileInspection => ({ ok: false, error });

  let st: fs.Stats | undefined;
  try {
    st = io.lstat(file);
  } catch (err) {
    const code = err instanceof Error && "code" in err ? String(err.code) : "error";
    if (code !== "ENOENT") return refuse(`cannot inspect ${file}: ${code}; not writing pi.skills`);
  }

  if (!st) return { ok: true, existed: false, doc: {} };

  if (st.isSymbolicLink()) {
    let target = "(unreadable)";
    try { target = io.readlink(file); } catch { /* message still names the file */ }
    return refuse(`${file} is a symlink (to ${target}); OpenRig never writes through a symlink, so pi.skills cannot be reconciled. Replace the link with this seat's own regular settings.json, or remove pi.skills from the spec.`);
  }
  if (!st.isFile()) return refuse(`${file} is not a regular file; OpenRig will not write pi.skills over it.`);
  if (st.size > PI_SETTINGS_JSON_MAX_BYTES) return refuse(`${file} is larger than ${String(PI_SETTINGS_JSON_MAX_BYTES)} bytes; not rewriting it.`);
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
  return { ok: true, existed: true, doc: parsed };
}

function reconcilePiSkillsSettingsFile(
  io: PiSettingsFs,
  targetDir: string,
  wanted: readonly PiSkillOverride[],
  tempSuffix?: () => string,
): ApplyPiSkillsSettingsResult {
  const file = nodePath.join(targetDir, "settings.json");
  const refuse = (error: string): ApplyPiSkillsSettingsResult => ({ ok: false, error });

  const inspected = inspectPiSkillsSettingsFile(io, file);
  if (!inspected.ok) return inspected;
  const { existed, doc } = inspected;

  if (existed && sameStringArray(doc["skills"], wanted)) {
    return { ok: true, wrote: false, changed: false };
  }

  const nextDoc: Record<string, unknown> = { ...doc, skills: [...wanted] };
  const suffix = (tempSuffix ?? (() => `${String(process.pid)}.${Math.random().toString(36).slice(2, 10)}`))();
  const tmp = nodePath.join(targetDir, `.settings.json.${suffix}.tmp`);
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
    io.fsyncDir(targetDir);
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

/** Read-only preflight for `<agentDir>/settings.json` before stopping a live occupant (workspaces-q0o2).
 *  Creates no directories and writes no files; absent directories pass since launch creates them. */
export function preflightPiSkillsSettings(opts: {
  stateRoot: string;
  agentDir: string;
  skills: readonly PiSkillOverride[] | undefined;
  fsOps?: PiSettingsFs | undefined;
}): { ok: true } | { ok: false; error: string } {
  if (opts.skills === undefined) return { ok: true };
  if (!normalizePiSkills(opts.skills)) {
    return { ok: false, error: "pi.skills is not valid (expected non-empty list of !glob, +path, -path entries); not touching settings.json" };
  }
  const io = opts.fsOps ?? realPiSettingsFs;
  const rel = nodePath.relative(opts.stateRoot, opts.agentDir);
  const parts = rel.split(nodePath.sep);
  if (rel === "" || rel.startsWith("..") || nodePath.isAbsolute(rel) || parts.some((part) => part === "" || part === "..")) {
    return { ok: false, error: `${opts.agentDir} is not below the Pi state root ${opts.stateRoot}; not writing ${SETTINGS_WORDING.noun}.` };
  }
  let walked = opts.stateRoot;
  for (const part of parts) {
    walked = nodePath.join(walked, part);
    let st: fs.Stats;
    try {
      st = io.lstat(walked);
    } catch (err) {
      const code = err instanceof Error && "code" in err ? String(err.code) : "error";
      if (code === "ENOENT") return { ok: true };
      return { ok: false, error: `cannot inspect ${walked}: ${code}; not writing ${SETTINGS_WORDING.noun}.` };
    }
    if (st.isSymbolicLink()) return { ok: false, error: `${walked} is a symlink; the runner never writes through a symlinked seat or agent directory, ${SETTINGS_WORDING.symlinkTail}` };
    if (!st.isDirectory()) return { ok: false, error: `${walked} is not a directory; not writing ${SETTINGS_WORDING.noun}.` };
  }
  const dirRefusal = agentDirRefusal(io, opts.stateRoot, opts.agentDir, SETTINGS_WORDING);
  if (dirRefusal) return { ok: false, error: dirRefusal };
  const inspected = inspectPiSkillsSettingsFile(io, nodePath.join(opts.agentDir, "settings.json"));
  return inspected.ok ? { ok: true } : inspected;
}

/** Read-only preflight for `<cwd>/.pi/settings.json` before stopping a live occupant (workspaces-q0o2).
 *  Creates no directories and writes no files; absent `.pi` passes since launch creates it. */
export function preflightPiProjectSkillsSettings(opts: {
  cwd: string;
  skills: readonly PiSkillOverride[] | undefined;
  fsOps?: PiSettingsFs | undefined;
}): { ok: true } | { ok: false; error: string } {
  if (opts.skills === undefined) return { ok: true };
  if (!normalizePiSkills(opts.skills)) {
    return { ok: false, error: "pi.skills is not valid (expected non-empty list of !glob, +path, -path entries); not touching .pi/settings.json" };
  }
  const io = opts.fsOps ?? realPiSettingsFs;
  let cwdStat: fs.Stats;
  try {
    cwdStat = io.lstat(opts.cwd);
  } catch (err) {
    const code = err instanceof Error && "code" in err ? String(err.code) : "error";
    return { ok: false, error: `cannot inspect seat cwd ${opts.cwd} (${code}); cannot reconcile pi.skills into .pi/settings.json` };
  }
  if (cwdStat.isSymbolicLink()) {
    let target = "(unreadable)";
    try { target = io.readlink(opts.cwd); } catch { /* message still names cwd */ }
    return { ok: false, error: `${opts.cwd} is a symlink (to ${target}); OpenRig never writes .pi/settings.json through a symlink, so pi.skills cannot be reconciled.` };
  }
  if (!cwdStat.isDirectory()) {
    return { ok: false, error: `${opts.cwd} is not a directory; cannot reconcile pi.skills into .pi/settings.json.` };
  }
  const piDir = nodePath.join(opts.cwd, ".pi");
  let piDirStat: fs.Stats;
  try {
    piDirStat = io.lstat(piDir);
  } catch (err) {
    const code = err instanceof Error && "code" in err ? String(err.code) : "error";
    if (code === "ENOENT") return { ok: true };
    return { ok: false, error: `cannot inspect ${piDir} (${code}); not writing pi.skills` };
  }
  if (piDirStat.isSymbolicLink()) {
    let target = "(unreadable)";
    try { target = io.readlink(piDir); } catch { /* message still names piDir */ }
    return { ok: false, error: `${piDir} is a symlink (to ${target}); OpenRig never writes .pi/settings.json through a symlink. Replace the link with a real directory, or remove pi.skills from the spec.` };
  }
  if (!piDirStat.isDirectory()) {
    return { ok: false, error: `${piDir} is not a directory; OpenRig will not write .pi/settings.json inside it.` };
  }
  const inspected = inspectPiSkillsSettingsFile(io, nodePath.join(piDir, "settings.json"));
  return inspected.ok ? { ok: true } : inspected;
}

export function applyPiSkillsSettings(opts: {
  stateRoot: string;
  agentDir: string;
  skills: readonly PiSkillOverride[] | undefined;
  fsOps?: PiSettingsFs | undefined;
  tempSuffix?: () => string;
}): ApplyPiSkillsSettingsResult {
  if (opts.skills === undefined) return { ok: true, wrote: false, changed: false };
  const wanted = normalizePiSkills(opts.skills);
  if (!wanted) {
    return { ok: false, error: "pi.skills is not valid (expected non-empty list of !glob, +path, -path entries); not touching settings.json" };
  }
  const io = opts.fsOps ?? realPiSettingsFs;
  const dirRefusal = agentDirRefusal(io, opts.stateRoot, opts.agentDir, SETTINGS_WORDING);
  if (dirRefusal) return { ok: false, error: dirRefusal };
  return reconcilePiSkillsSettingsFile(io, opts.agentDir, wanted, opts.tempSuffix);
}

/**
 * Reconcile `pi.skills` into `<cwd>/.pi/settings.json` so Pi 1.8.0's `projectOverrides.skills`
 * filters project/cwd-scoped `.agents/skills/` (including leftover Codex copies in a seat workspace
 * and ancestor `.agents/skills/` directories) as well as `<cwd>/.pi/skills/`.
 */
export function applyPiProjectSkillsSettings(opts: {
  cwd: string;
  skills: readonly PiSkillOverride[] | undefined;
  fsOps?: PiSettingsFs | undefined;
  tempSuffix?: () => string;
}): ApplyPiSkillsSettingsResult {
  if (opts.skills === undefined) return { ok: true, wrote: false, changed: false };
  const wanted = normalizePiSkills(opts.skills);
  if (!wanted) {
    return { ok: false, error: "pi.skills is not valid (expected non-empty list of !glob, +path, -path entries); not touching .pi/settings.json" };
  }
  const io = opts.fsOps ?? realPiSettingsFs;
  let cwdStat: fs.Stats;
  try {
    cwdStat = io.lstat(opts.cwd);
  } catch (err) {
    const code = err instanceof Error && "code" in err ? String(err.code) : "error";
    return { ok: false, error: `cannot inspect seat cwd ${opts.cwd} (${code}); cannot reconcile pi.skills into .pi/settings.json` };
  }
  if (cwdStat.isSymbolicLink()) {
    let target = "(unreadable)";
    try { target = io.readlink(opts.cwd); } catch { /* message still names cwd */ }
    return { ok: false, error: `${opts.cwd} is a symlink (to ${target}); OpenRig never writes .pi/settings.json through a symlink, so pi.skills cannot be reconciled.` };
  }
  if (!cwdStat.isDirectory()) {
    return { ok: false, error: `${opts.cwd} is not a directory; cannot reconcile pi.skills into .pi/settings.json.` };
  }

  const piDir = nodePath.join(opts.cwd, ".pi");
  let piDirStat: fs.Stats | undefined;
  try {
    piDirStat = io.lstat(piDir);
  } catch (err) {
    const code = err instanceof Error && "code" in err ? String(err.code) : "error";
    if (code !== "ENOENT") {
      return { ok: false, error: `cannot inspect ${piDir} (${code}); not writing pi.skills` };
    }
  }
  if (piDirStat) {
    if (piDirStat.isSymbolicLink()) {
      let target = "(unreadable)";
      try { target = io.readlink(piDir); } catch { /* message still names piDir */ }
      return { ok: false, error: `${piDir} is a symlink (to ${target}); OpenRig never writes .pi/settings.json through a symlink. Replace the link with a real directory, or remove pi.skills from the spec.` };
    }
    if (!piDirStat.isDirectory()) {
      return { ok: false, error: `${piDir} is not a directory; OpenRig will not write .pi/settings.json inside it.` };
    }
  } else {
    if (io.mkdirDir === undefined && realPiSettingsFs.mkdirDir === undefined) {
      throw new Error("pi settings fs missing mkdirDir");
    }
    try {
      if (io.mkdirDir !== undefined) io.mkdirDir(piDir);
      else realPiSettingsFs.mkdirDir?.(piDir);
    } catch (err) {
      const code = err instanceof Error && "code" in err ? String(err.code) : "error";
      return { ok: false, error: `could not create ${piDir}: ${code}; pi.skills cannot be reconciled into .pi/settings.json` };
    }
  }

  return reconcilePiSkillsSettingsFile(io, piDir, wanted, opts.tempSuffix);
}
