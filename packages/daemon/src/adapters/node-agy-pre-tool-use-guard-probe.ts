// workspaces-x0hp3: Node filesystem adapter implementing AgyPreToolUseGuardBinaryProbe.
// Follows symlinks (e.g. ~/.local/bin/bash-guard -> ~/.agents-release/current/scripts/bash-guard)
// and verifies the resolved target is a regular file with X_OK / R_OK access.

import fs from "node:fs";
import type { AgyPreToolUseGuardBinaryProbe } from "../domain/provider/agy/agy-pre-tool-use-guard.js";

function formatFsError(err: unknown): string {
  if (err instanceof Error) {
    const code = "code" in err && typeof err.code === "string" ? `${err.code}: ` : "";
    return `${code}${err.message}`;
  }
  return typeof err === "string" ? err : "filesystem check failed";
}

function checkFileWithMode(
  filePath: string,
  mode: number,
  modeLabel: string,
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
    fs.accessSync(filePath, mode);
  } catch (err) {
    return { ok: false, reason: `file is not ${modeLabel} (${formatFsError(err)})` };
  }
  return { ok: true };
}

export const nodeAgyPreToolUseGuardBinaryProbe: AgyPreToolUseGuardBinaryProbe = {
  checkExecutable: (binaryPath: string) => checkFileWithMode(binaryPath, fs.constants.X_OK, "executable"),
  checkReadableFile: (filePath: string) => checkFileWithMode(filePath, fs.constants.R_OK, "readable"),
};
