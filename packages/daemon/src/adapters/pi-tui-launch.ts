// HarnessTax 3B-tui: interactive full-TUI Pi command builder & seat environment prep.
//
// Launches `pi` directly inside the seat's tmux pane (interactive TUI, never the
// read-only transcript mirror) backed by OpenRig's managed Pi extensions:
// - rig-body-guard.cjs (REQUIRED; fails closed if missing)
// - openrig-tui-bridge.cjs (REQUIRED; writes runner-state.json sidecar from Pi events)
// - killed-command-note.cjs (OPTIONAL; appended when present)
//
// Keeps RPC child argv construction strictly confined to `pi-runner-protocol.ts`
// and `pi-runner.ts` per the `pi-runner-rig-body-guard.test.ts` census invariant.

import fs from "node:fs";
import nodePath from "node:path";
import { shellQuote } from "./shell-quote.js";
import {
  piSeatPaths,
  PI_PROVIDER_ENV_VARS,
  piEnvPassthroughRefusal,
  type PiModelOverrides,
} from "./pi-runner-protocol.js";
import { resolvePiExtensions } from "../domain/pi-extension-policy.js";
import { applyPiModelOverrides } from "./pi-model-overrides.js";
import { linkPiOperatorLogin, piSeatCredentialRefusal } from "./pi-operator-login.js";

export function piAssetsDir(fromDir = import.meta.dirname): string {
  return nodePath.resolve(fromDir, "..", "..", "assets", "plugins", "openrig-core", "pi");
}

export function piTuiBridgeExtensionPath(fromDir = import.meta.dirname): string {
  return nodePath.join(piAssetsDir(fromDir), "openrig-tui-bridge.cjs");
}

export function piRigBodyGuardPath(fromDir = import.meta.dirname): string {
  return nodePath.join(piAssetsDir(fromDir), "rig-body-guard.cjs");
}

export function piKilledCommandNotePath(fromDir = import.meta.dirname): string {
  return nodePath.join(piAssetsDir(fromDir), "killed-command-note.cjs");
}

export interface BuildPiTuiCommandOptions {
  sessionName: string;
  stateRoot: string;
  cwd: string;
  model?: string;
  trust: "approve" | "no-approve";
  sessionFile?: string;
  forkRef?: string;
  launchId: string;
  envPassthrough?: readonly string[];
  extraTools?: readonly string[];
  noMcp?: boolean;
  assetsDir?: string;
  exists?: (filePath: string) => boolean;
}

export type BuildPiTuiCommandResult =
  | { ok: true; command: string; argv: string[]; envAssignments: Record<string, string> }
  | { ok: false; error: string };

/**
 * Pure interactive Pi TUI command builder. Resolves required & optional extensions via
 * the domain `resolvePiExtensions` policy (failing closed on missing required extensions)
 * and builds the direct interactive `pi` argv + explicit seat env assignments.
 */
export function buildPiTuiCommand(opts: BuildPiTuiCommandOptions): BuildPiTuiCommandResult {
  const exists = opts.exists ?? ((p: string) => fs.existsSync(p));
  const dir = opts.assetsDir ?? piAssetsDir();
  const guardPath = nodePath.join(dir, "rig-body-guard.cjs");
  const bridgePath = nodePath.join(dir, "openrig-tui-bridge.cjs");
  const killedPath = nodePath.join(dir, "killed-command-note.cjs");

  const resolvedExt = resolvePiExtensions([
    { id: "rig-body-guard", path: guardPath, required: true, missingReason: "not starting Pi without rig-body-guard.cjs" },
    { id: "openrig-tui-bridge", path: bridgePath, required: true, missingReason: "not starting interactive Pi TUI without openrig-tui-bridge.cjs" },
    { id: "killed-command-note", path: killedPath, required: false, missingReason: "killed-command-note.cjs missing; continuing without killed-command note" },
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
  const envAssignments: Record<string, string> = {
    PI_CODING_AGENT_DIR: paths.agentDir,
    PI_CODING_AGENT_SESSION_DIR: paths.sessionsDir,
    OPENRIG_PI_SIDECAR_PATH: paths.runnerStatePath,
    OPENRIG_PI_LAUNCH_ID: opts.launchId,
    OPENRIG_PI_SESSION_NAME: opts.sessionName,
  };

  // Forward the declared provider's key if present in the daemon env (matching BR-3),
  // plus any spec-approved env_passthrough names that are set.
  const provider = opts.model?.includes("/") ? opts.model.slice(0, opts.model.indexOf("/")).trim().toLowerCase() : undefined;
  const providerKey = provider ? PI_PROVIDER_ENV_VARS[provider] : undefined;
  if (providerKey && process.env[providerKey]) {
    envAssignments[providerKey] = process.env[providerKey]!;
  }
  for (const name of opts.envPassthrough ?? []) {
    if (process.env[name] !== undefined) {
      envAssignments[name] = process.env[name]!;
    }
  }

  const argv: string[] = [
    "pi",
    "--session-dir", paths.sessionsDir,
    "--name", opts.sessionName,
    opts.trust === "approve" ? "--approve" : "--no-approve",
  ];
  if (opts.model) argv.push("--model", opts.model);
  if (opts.sessionFile) argv.push("--session", opts.sessionFile);
  else if (opts.forkRef) argv.push("--fork", opts.forkRef);
  if (opts.noMcp) argv.push("--no-mcp");
  if (opts.extraTools && opts.extraTools.length > 0) {
    argv.push("--tools", opts.extraTools.join(","));
  }
  for (const ext of resolvedExt.paths) {
    argv.push("--extension", ext);
  }

  const envParts = Object.entries(envAssignments).map(([k, v]) => `${k}=${shellQuote(v)}`);
  const command = `env ${envParts.join(" ")} ${argv.map(shellQuote).join(" ")}`;
  return { ok: true, command, argv, envAssignments };
}

/**
 * Prepare a Pi TUI seat's isolated agentDir (operator login link, model_overrides, and
 * credential refusal checks) before launching interactive `pi`.
 */
export function preparePiTuiSeatAgentDir(opts: {
  stateRoot: string;
  sessionName: string;
  modelOverrides?: PiModelOverrides;
  operatorLoginDir?: string;
  linkOperatorModels?: boolean;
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
  const refusal = piSeatCredentialRefusal(paths.agentDir, opts.operatorLoginDir);
  if (refusal) return { ok: false, error: refusal };
  return { ok: true };
}
