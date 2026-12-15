// workspaces-x0hp3: Node filesystem adapter implementing AgyPreToolUseGuardBinaryProbe.
// Follows symlinks (e.g. ~/.local/bin/bash-guard -> ~/.agents-release/current/scripts/bash-guard),
// resolves realpath for seat-writable root confinement, refuses group/world-writable binaries,
// and verifies regular file + X_OK / R_OK access.

import fs from "node:fs";
import type { AgyPreToolUseGuardBinaryProbe } from "../domain/provider/agy/agy-pre-tool-use-guard.js";

function formatFsError(err: unknown): string {
  if (err instanceof Error) {
    const code = "code" in err && typeof err.code === "string" ? `${err.code}: ` : "";
    return `${code}${err.message}`;
  }
  return typeof err === "string" ? err : "filesystem check failed";
}

function checkExecutableFile(
  filePath: string,
): { readonly ok: true; readonly realPath: string } | { readonly ok: false; readonly reason: string } {
  let realPath: string;
  try {
    realPath = fs.realpathSync(filePath);
  } catch (err) {
    return { ok: false, reason: formatFsError(err) };
  }
  try {
    const st = fs.statSync(realPath);
    if (!st.isFile()) {
      return { ok: false, reason: "path is not a regular file" };
    }
    if ((st.mode & 0o022) !== 0) {
      return { ok: false, reason: "file is group- or world-writable" };
    }
  } catch (err) {
    return { ok: false, reason: formatFsError(err) };
  }
  try {
    fs.accessSync(realPath, fs.constants.X_OK);
  } catch (err) {
    return { ok: false, reason: `file is not executable (${formatFsError(err)})` };
  }
  return { ok: true, realPath };
}

function checkReadableFile(
  filePath: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) {
      return { ok: false, reason: "path is not a regular file" };
    }
  } catch (err) {
    return { ok: false, reason: formatFsError(err) };
  }
  try {
    fs.accessSync(filePath, fs.constants.R_OK);
  } catch (err) {
    return { ok: false, reason: `file is not readable (${formatFsError(err)})` };
  }
  return { ok: true };
}

function resolveRealPath(dirPath: string): string | null {
  try {
    return fs.realpathSync(dirPath);
  } catch {
    return null;
  }
}

export const nodeAgyPreToolUseGuardBinaryProbe: AgyPreToolUseGuardBinaryProbe = {
  checkExecutable: checkExecutableFile,
  checkReadableFile,
  resolveRealPath,
};
