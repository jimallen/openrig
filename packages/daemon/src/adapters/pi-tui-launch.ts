// HarnessTax U7b: interactive full-TUI Pi command/argv builders & seat environment prep.
//
// Security contract (verify-sec U7b):
// - The pane runs `node <pi-tui-runner.js> ...` via `buildPiRunnerCommand` — NEVER
//   an `env KEY=... pi ...` shell line. Zero provider keys or env values appear in
//   the command line, staged scripts, or argv.
// - Inside `pi-tui-runner.ts`, the child `pi` process receives ONLY the deny-by-default
//   env constructed by `buildPiChildEnv` plus four non-secret OpenRig bridge pointers
//   (`OPENRIG_PI_SIDECAR_PATH`, `OPENRIG_PI_LAUNCH_ID`, `OPENRIG_PI_SESSION_NAME`,
//   `OPENRIG_PI_SEAT_ROOT`).
// - Required extensions (`rig-body-guard.cjs`, `openrig-tui-bridge.mjs`) fail closed;
//   optional extensions (`killed-command-note.cjs`) warn through `sanitizeForPane`.
// - Keeps RPC child argv construction strictly confined to `pi-runner-protocol.ts`
//   and `pi-runner.ts` per the `pi-runner-rig-body-guard-census.test.ts` census invariant.

import fs from "node:fs";
import nodePath from "node:path";
import {
  buildPiChildEnv,
  piSeatPaths,
  piEnvPassthroughRefusal,
  type PiModelOverrides,
} from "./pi-runner-protocol.js";
import { resolvePiExtensions } from "../domain/provider/pi/pi-extension-policy.js";
import { applyPiModelOverrides } from "./pi-model-overrides.js";
import { applyPiProjectSkillsSettings, applyPiSkillsSettings } from "./pi-settings.js";
import type { PiSkillOverride } from "../domain/provider/pi/pi-skills.js";
import { linkPiOperatorLogin, piSeatCredentialRefusal } from "./pi-operator-login.js";

export function piAssetsDir(fromDir: string = import.meta.dirname): string {
  return nodePath.resolve(fromDir, "..", "..", "assets", "plugins", "openrig-core", "pi");
}

export function piTuiBridgeExtensionPath(fromDir: string = import.meta.dirname): string {
  return nodePath.join(piAssetsDir(fromDir), "openrig-tui-bridge.mjs");
}

export function piRigBodyGuardPath(fromDir: string = import.meta.dirname): string {
  return nodePath.join(piAssetsDir(fromDir), "rig-body-guard.cjs");
}

export function piKilledCommandNotePath(fromDir: string = import.meta.dirname): string {
  return nodePath.join(piAssetsDir(fromDir), "killed-command-note.cjs");
}

export function piCodeModeExtensionAssetPath(fromDir: string = import.meta.dirname): string {
  return nodePath.join(piAssetsDir(fromDir), "code-mode-extension.cjs");
}

/** Default compiled path for `pi-tui-runner.js` beside `pi-runner.js`. */
export function defaultPiTuiRunnerEntryPath(runnerEntryPath: string): string {
  return nodePath.join(nodePath.dirname(runnerEntryPath), "pi-tui-runner.js");
}

export interface BuildPiTuiChildPlanOptions {
  sessionName: string;
  stateRoot: string;
  cwd: string;
  model?: string | undefined;
  trust: "approve" | "no-approve";
  sessionFile?: string | undefined;
  forkRef?: string | undefined;
  launchId: string;
  envPassthrough?: readonly string[] | undefined;
  extraTools?: readonly string[];
  noMcp?: boolean;
  assetsDir?: string | undefined;
  exists?: (filePath: string) => boolean;
  sourceEnv?: Record<string, string | undefined>;
  nodeId?: string | undefined;
  openrigHome?: string | undefined;
  openrigUrl?: string | undefined;
  codeMode?: boolean | undefined;
}

export type BuildPiTuiChildPlanResult =
  | { ok: true; argv: string[]; env: Record<string, string>; warnings: string[] }
  | { ok: false; error: string };

/**
 * Pure interactive Pi TUI child plan builder (used inside `pi-tui-runner.ts` — NEVER
 * interpolated into a shell command). Resolves required & optional extensions via the
 * domain `resolvePiExtensions` policy and constructs the deny-by-default child env via
 * `buildPiChildEnv`.
 */
export function buildPiTuiChildPlan(opts: BuildPiTuiChildPlanOptions): BuildPiTuiChildPlanResult {
  const exists = opts.exists ?? ((p: string) => fs.existsSync(p));
  const dir = opts.assetsDir ?? piAssetsDir();
  const guardPath = nodePath.join(dir, "rig-body-guard.cjs");
  const bridgePath = nodePath.join(dir, "openrig-tui-bridge.mjs");
  const killedPath = nodePath.join(dir, "killed-command-note.cjs");
  const codeModePath = nodePath.join(dir, "code-mode-extension.cjs");

  const resolvedExt = resolvePiExtensions([
    { id: "rig-body-guard", path: guardPath, required: true, missingReason: "not starting Pi without rig-body-guard.cjs" },
    { id: "openrig-tui-bridge", path: bridgePath, required: true, missingReason: "not starting interactive Pi TUI without openrig-tui-bridge.mjs" },
    { id: "killed-command-note", path: killedPath, required: false, missingReason: "killed-command-note.cjs missing; continuing without killed-command note" },
    ...(opts.codeMode === true ? [{ id: "openrig-code-mode", path: codeModePath, required: true, missingReason: "not starting Pi Code Mode without code-mode-extension.cjs" }] : []),
  ], exists);
  if (!resolvedExt.ok) {
    return { ok: false, error: resolvedExt.error };
  }

  for (const name of opts.envPassthrough ?? []) {
    const refusal = piEnvPassthroughRefusal(name);
    if (refusal) {
      return { ok: false, error: `env_passthrough "${name}": ${refusal}` };
    }
  }

  const paths = piSeatPaths(opts.stateRoot, opts.sessionName);
  const env = buildPiChildEnv(opts.sourceEnv ?? process.env, {
    agentDir: paths.agentDir,
    sessionsDir: paths.sessionsDir,
    model: opts.model,
    runtime: "pi",
    sessionName: opts.sessionName,
    nodeId: opts.nodeId,
    openrigHome: opts.openrigHome,
    openrigUrl: opts.openrigUrl,
    extraNames: opts.envPassthrough,
  });
  // Non-secret bridge pointers so openrig-tui-bridge.mjs knows where to write
  // runner-state.json and seat-gate.log.
  env["OPENRIG_PI_SIDECAR_PATH"] = paths.runnerStatePath;
  env["OPENRIG_PI_LAUNCH_ID"] = opts.launchId;
  env["OPENRIG_PI_SESSION_NAME"] = opts.sessionName;
  env["OPENRIG_PI_SEAT_ROOT"] = paths.seatRoot;

  const argv: string[] = [
    "--session-dir", paths.sessionsDir,
    "--name", opts.sessionName,
    opts.trust === "approve" ? "--approve" : "--no-approve",
  ];
  if (opts.model?.trim()) argv.push("--model", opts.model.trim());
  if (opts.sessionFile) argv.push("--session", opts.sessionFile);
  else if (opts.forkRef) argv.push("--fork", opts.forkRef);
  if (opts.noMcp) argv.push("--no-mcp");
  if (opts.extraTools && opts.extraTools.length > 0) {
    argv.push("--tools", opts.extraTools.join(","));
  }
  for (const ext of resolvedExt.paths) {
    argv.push("--extension", ext);
  }

  return { ok: true, argv, env, warnings: [...resolvedExt.warnings] };
}

/**
 * Prepare a Pi TUI seat's isolated agentDir (operator login link, model_overrides, and
 * credential refusal checks) before launching interactive `pi`.
 */
export function preparePiTuiSeatAgentDir(opts: {
  stateRoot: string;
  sessionName: string;
  cwd?: string;
  modelOverrides?: PiModelOverrides | undefined;
  operatorLoginDir?: string | undefined;
  linkOperatorModels?: boolean | undefined;
  piSkills?: readonly PiSkillOverride[] | undefined;
}): { ok: true } | { ok: false; error: string } {
  const paths = piSeatPaths(opts.stateRoot, opts.sessionName);
  if (opts.linkOperatorModels && opts.modelOverrides !== undefined) {
    return {
      ok: false,
      error: "link_operator_models and model_overrides cannot be combined: a linked models.json is the operator's, and model_overrides are written into the seat's own",
    };
  }
  if (opts.operatorLoginDir) {
    const linked = linkPiOperatorLogin({
      stateRoot: opts.stateRoot,
      agentDir: paths.agentDir,
      sessionName: opts.sessionName,
      operatorDir: opts.operatorLoginDir,
      linkModels: opts.linkOperatorModels === true,
    });
    if (!linked.ok) return { ok: false, error: linked.error };
  }
  if (opts.modelOverrides !== undefined) {
    const applied = applyPiModelOverrides({
      stateRoot: opts.stateRoot,
      agentDir: paths.agentDir,
      overrides: opts.modelOverrides,
    });
    if (!applied.ok) return { ok: false, error: applied.error };
  }
  if (opts.piSkills !== undefined) {
    const applied = applyPiSkillsSettings({
      stateRoot: opts.stateRoot,
      agentDir: paths.agentDir,
      skills: opts.piSkills,
    });
    if (!applied.ok) return { ok: false, error: applied.error };
    if (opts.cwd) {
      const projectApplied = applyPiProjectSkillsSettings({
        cwd: opts.cwd,
        skills: opts.piSkills,
      });
      if (!projectApplied.ok) return { ok: false, error: projectApplied.error };
    }
  }
  const refusal = piSeatCredentialRefusal(paths.agentDir, opts.operatorLoginDir);
  if (refusal) return { ok: false, error: refusal };
  return { ok: true };
}
