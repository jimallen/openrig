// workspaces-pocg.3 step 4, hexagonal burn-down: how the domain holds a short conversation with `codex app-server` (JSON-RPC lines over its stdio). The two readers that do
// (the sandbox network default, codex-network-default.ts, and the usage windows, provider/codex-usage-reader.ts) say WHAT to ask and how to judge the answers; the node
// adapter (src/adapters/node-codex-app-server.ts) starts the process in its own group, frames the lines, bounds the wait and the output, and always stops the group.

import type { HostEnvVars } from "../../host-environment.js";
import type { ProgramStartFailureKind } from "../../program-start.js";

export interface AppServerRequest {
  /** Arguments after `codex`. */
  args: readonly string[];
  cwd?: string | undefined;
  env: HostEnvVars;
  /** Merge these overrides over the host environment when starting the child. */
  inheritEnvironment?: boolean;
  /** The answers must all arrive within this. */
  deadlineMs: number;
  /** How long the process group gets at each stop step (and for the reap) once the conversation ends. */
  graceMs: number;
  /** The most output the conversation accepts. */
  maxOutputBytes: number;
}

/** Why a conversation ended without the script finishing it. */
export type AppServerEnd =
  | { kind: "spawn_failed"; cause: ProgramStartFailureKind; message: string }
  | { kind: "exited"; code: number | null; signal: string | null }
  | { kind: "input_closed" }
  | { kind: "output_too_large" }
  | { kind: "deadline" };

/** One JSON-RPC response to a request of ours: it has a numeric id and no `method` (notifications and server requests carry one). */
export type AppServerResponse = Record<string, unknown> & { id: number; result?: unknown; error?: unknown };

export type SendToAppServer = (message: Record<string, unknown>) => void;

/** What a reader says about its conversation. */
export interface AppServerScript<T> {
  /** Called once the process is listening: send the first request. */
  start(send: SendToAppServer): void;
  /** Called for each response: a defined return ends the conversation with it; undefined keeps listening. */
  onResponse(response: AppServerResponse, send: SendToAppServer): T | undefined;
  /** Called when the conversation ends some other way. */
  onEnd(end: AppServerEnd): T;
}

export interface CodexAppServerConversation {
  /** Runs the script against a fresh `codex` process; resolves with the script's answer after the process group is stopped. Never rejects. */
  converse<T>(request: AppServerRequest, script: AppServerScript<T>): Promise<T>;
}
