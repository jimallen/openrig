// Slice 01 (OPR.0.7.0.1) — one bounded read of the Codex login's native usage windows. A one-shot
// `codex app-server` started with the PATH, HOME and CODEX_HOME a seat session gets answers
// `account/read` (refreshToken:false) and `account/rateLimits/read`, then exits on stdin EOF; the
// reader's process group is stopped the same way as the #275 network reader. It runs only on an
// explicit refresh: ordinary provider reads never call it.
//
// Identity comes only from the two RPC answers. The reader never opens auth.json or any token.
// Side effects: Codex startup may write its own state files in the shared CODEX_HOME (its databases,
// installation id, bundled skills), and a backend read may refresh the login's token in auth.json, as
// any Codex start can. Plugins and apps are off for this read, so no plugin sync runs.

import type { CodexAppServerConversation } from "./codex/codex-app-server-conversation.js";
import type { Clock } from "../time-values.js";

export type CodexUsageFailureReason =
  | "binary_not_found"
  | "spawn_failed"
  | "rpc_error"
  | "unrecognized_shape"
  | "timeout"
  | "child_exited"
  | "output_too_large";

/** The two raw answers, as the app-server sent them. Normalizing is the windows module's job. */
export type CodexUsageReadOutcome =
  | { ok: true; observedAt: string; account: unknown; rateLimits: unknown }
  | { ok: false; at: string; reason: CodexUsageFailureReason; detail: string };

export type CodexUsageReader = () => Promise<CodexUsageReadOutcome>;

export interface CodexUsageReaderOptions {
  /** The PATH, HOME and CODEX_HOME a seat session gets. */
  launchPath?: string | undefined;
  home?: string;
  codexHome?: string;
  /** Answers must arrive within this; then stdin EOF, and TERM/KILL of the reader's process group. */
  deadlineMs?: number;
  graceMs?: number;
  maxOutputBytes?: number;
  clock: Clock;
}

/** The app-server, with plugins and apps switched off for this read only (as `codex-network-default.ts`). */
export const CODEX_USAGE_READER_ARGS: string[] = ["-c", "features.plugins=false", "-c", "features.apps=false", "app-server"];

/** Native reads take 25–35 s (Ops' readers); the refresh is bounded by the upper end. */
export const CODEX_USAGE_READ_DEADLINE_MS = 35_000;
/** How long the reader's process group gets at each stop step (and for the reap) once the read ends. */
export const CODEX_USAGE_READ_GRACE_MS = 2_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function codexUsageReader(conversation: CodexAppServerConversation, options: CodexUsageReaderOptions): CodexUsageReader {
  const deadlineMs = options.deadlineMs ?? CODEX_USAGE_READ_DEADLINE_MS;
  const graceMs = options.graceMs ?? CODEX_USAGE_READ_GRACE_MS;
  const maxOutputBytes = options.maxOutputBytes ?? 1024 * 1024;
  const { clock } = options;
  return async () => {
    const env = {
      ...(options.launchPath ? { PATH: options.launchPath } : {}),
      ...(options.home ? { HOME: options.home } : {}),
      ...(options.codexHome ? { CODEX_HOME: options.codexHome } : {}),
    };
    const fail = (reason: CodexUsageFailureReason, detail: string): CodexUsageReadOutcome => ({ ok: false, at: clock.now(), reason, detail });
    let account: unknown;
    // Plugins and apps off, as the #275 network reader starts it: no plugin sync during a usage read.
    return conversation.converse<CodexUsageReadOutcome>({ args: CODEX_USAGE_READER_ARGS, cwd: options.home, env, inheritEnvironment: true, deadlineMs, graceMs, maxOutputBytes }, {
      start: (send) => { send({ id: 1, method: "initialize", params: { clientInfo: { name: "openrig_usage_windows", version: "1.0.0" }, capabilities: null } }); },
      onResponse: (message, send) => {
        if (message.error !== undefined) {
          const method = message.id === 1 ? "initialize" : message.id === 2 ? "account/read" : "account/rateLimits/read";
          let text = "";
          if (isRecord(message.error) && typeof message.error["message"] === "string") {
            const detail = message.error["message"];
            const newline = detail.indexOf("\n");
            text = `: ${newline === -1 ? detail : detail.slice(0, newline)}`;
          }
          return fail("rpc_error", `codex app-server returned an error for ${method}${text}`);
        }
        if (message.id === 1) {
          send({ method: "initialized", params: {} });
          send({ id: 2, method: "account/read", params: { refreshToken: false } });
        } else if (message.id === 2) {
          account = message.result;
          send({ id: 3, method: "account/rateLimits/read" });
        } else if (message.id === 3) {
          return { ok: true, observedAt: clock.now(), account, rateLimits: message.result };
        }
        return undefined;
      },
      onEnd: (end) => {
        switch (end.kind) {
          case "spawn_failed":
            return end.cause === "not_installed" ? fail("binary_not_found", "no codex executable on the daemon's PATH") : fail("spawn_failed", `codex app-server could not start: ${end.message}`);
          case "exited": return fail("child_exited", `codex app-server exited before answering (${end.signal ?? `code ${end.code === null ? "unknown" : String(end.code)}`})`);
          case "input_closed": return fail("child_exited", "codex app-server closed its input before answering");
          case "output_too_large": return fail("output_too_large", `codex app-server answered with more than ${String(maxOutputBytes)} bytes`);
          case "deadline": return fail("timeout", `codex app-server did not answer within ${String(deadlineMs)} ms`);
        }
      },
    });
  };
}
