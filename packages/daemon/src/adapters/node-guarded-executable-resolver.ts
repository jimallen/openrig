// workspaces-q0ygw.3.2 (EDG P3b, verify-sec F2): OS-truth executable realpath resolver adapter.
// Resolves authored argv[0] (either an absolute path or a bare command name on PATH) via osRealPath and X_OK check
// so symlinks pointing at forbidden shell/interpreter NAMES fail closed (it never reads the file, so a #! script passes:
// GUARDED_EXEC_EXECUTABLE_CHECK_SCOPE, workspaces-bo7ji), and absolute-path allowlist rules match only
// against the resolved realpath (for bare-name rules, the domain checks the resolved path against the forbidden denylist).
// P3c runtime execution MUST resolve again at exec time and exec the resolved realpath (TOCTOU defense).
import { accessSync, constants, statSync } from "node:fs";
import * as path from "node:path";
import type { ExecutableResolutionResult, GuardedExecutableResolver } from "../domain/workflow/ports.js";
import { osRealPath } from "./os-real-path.js";

function isExecutableRegularFile(candidate: string): string | null {
  try {
    accessSync(candidate, constants.X_OK);
    const real = osRealPath(candidate);
    if (!statSync(real).isFile()) return null;
    accessSync(real, constants.X_OK);
    return real;
  } catch {
    return null;
  }
}

function isBareExecutableName(executable: string): boolean {
  return (
    executable.length > 0 &&
    !executable.includes("\0") &&
    !executable.includes("/") &&
    !executable.includes("\\") &&
    executable !== "." &&
    executable !== ".."
  );
}

export class NodeGuardedExecutableResolver implements GuardedExecutableResolver {
  private readonly getPathEnv: () => string;

  constructor(pathEnv: string | (() => string)) {
    this.getPathEnv = typeof pathEnv === "function" ? pathEnv : () => pathEnv;
  }

  resolve(executable: string): ExecutableResolutionResult {
    if (!executable || executable.includes("\0")) {
      return { ok: false, reason: "invalid_executable_name" };
    }
    if (path.isAbsolute(executable)) {
      const real = isExecutableRegularFile(executable);
      if (real === null) {
        return { ok: false, reason: `executable "${executable}" does not exist or is not executable` };
      }
      return { ok: true, resolvedPath: real };
    }
    if (!isBareExecutableName(executable)) {
      return { ok: false, reason: `executable "${executable}" is not an absolute path or bare command name` };
    }

    // Bare command name: search absolute entries of PATH only (never relative/empty entries like "." or "").
    let rawPath: string;
    try {
      rawPath = this.getPathEnv();
    } catch {
      return { ok: false, reason: "path_env_unreadable" };
    }
    for (const dir of rawPath.split(path.delimiter)) {
      if (!dir || !path.isAbsolute(dir)) continue;
      const candidate = path.join(dir, executable);
      const real = isExecutableRegularFile(candidate);
      if (real !== null) {
        return { ok: true, resolvedPath: real };
      }
    }
    return { ok: false, reason: `executable "${executable}" not found on PATH` };
  }
}
