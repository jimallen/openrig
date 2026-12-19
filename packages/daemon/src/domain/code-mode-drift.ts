// workspaces-vf4pb.1: Pure Code Mode drift evaluator comparing a running seat's live launch
// (`sessions.code_mode`) against its effective declared Code Mode (`nodes.code_mode` + default-on policy).
// Zero I/O, zero database imports.

import { resolveEffectiveCodeMode, supportsCodeMode } from "./provider/ports.js";

export type CodeModeDeclarationSource = "explicit" | "default";

export type CodeModeDrift =
  | {
      readonly state: "aligned";
      readonly declared: boolean;
      readonly launched: boolean;
      readonly declarationSource: CodeModeDeclarationSource;
    }
  | {
      readonly state: "drifted";
      readonly declared: boolean;
      readonly launched: boolean;
      readonly declarationSource: CodeModeDeclarationSource;
      readonly reason: string;
    }
  | {
      readonly state: "not_applicable";
      readonly reason: string;
    };

export interface CodeModeDriftInput {
  readonly runtime: string | null | undefined;
  readonly rigName: string | null | undefined;
  readonly sessionStatus: string | null | undefined;
  /** Explicit node declaration (`nodes.code_mode`: `true` for 1, `false` for 0, `null | undefined` for undeclared). */
  readonly nodeCodeMode: boolean | null | undefined;
  readonly nodeRemoteControl?: boolean | null | undefined;
  readonly nodeClaudeConfigDir?: string | null | undefined;
  /** Live session launch flag (`sessions.code_mode === 1`). */
  readonly sessionCodeMode: boolean;
}

export function evaluateCodeModeDrift(input: CodeModeDriftInput): CodeModeDrift {
  if (input.sessionStatus !== "running") {
    return { state: "not_applicable", reason: "seat is not running" };
  }
  if (!supportsCodeMode(input.runtime)) {
    return { state: "not_applicable", reason: `runtime ${input.runtime ?? "unknown"} does not support Code Mode` };
  }
  const declarationSource: CodeModeDeclarationSource =
    input.nodeCodeMode === true || input.nodeCodeMode === false ? "explicit" : "default";
  const declared = resolveEffectiveCodeMode({
    runtime: input.runtime,
    declared: input.nodeCodeMode,
    remoteControl: input.nodeRemoteControl,
    claudeConfigDir: input.nodeClaudeConfigDir,
    rigName: input.rigName,
  });
  const launched = input.sessionCodeMode;
  if (declared === launched) {
    return { state: "aligned", declared, launched, declarationSource };
  }
  const reason = declared
    ? `Code Mode drift: seat expects Code Mode ON (${declarationSource}), but live session launched WITHOUT Code Mode`
    : `Code Mode drift: seat expects Code Mode OFF (${declarationSource}), but live session launched WITH Code Mode`;
  return { state: "drifted", declared, launched, declarationSource, reason };
}
