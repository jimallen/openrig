// workspaces-l6g3 (b): the ClaudeSessionListing port over the claude CLI (`claude agents --json`). This adapter holds the only knowledge of that command's
// shape (the anti-corruption translation: a row of kind "background" becomes a domain BackgroundSession) and the only place the daemon runs the claude binary
// for this sweep.
//
// Measured on sparky 2026-11-25 (claude 2.1.332, a private HOME): the command is read-only, starts no daemon of its own, answers a JSON array in the
// plain form (live sessions only; `--all` adds finished history and is NOT used here), and each element is an object with `kind` ("interactive" or
// "background") and, for a background row, string `id` (the short id `claude stop` takes), `sessionId` and `cwd`.
//
// The child runs with an allowlisted environment: the variables claude needs to find its config and its daemon socket, and nothing else (no OPENRIG_*,
// no tokens, no API keys), with the seat's Claude config home pinned. No shell: the binary is a fixed name with fixed arguments.
import { execFile } from "node:child_process";
import path from "node:path";
import { PLAIN_BACKGROUND_ID, type BackgroundSession, type ClaudeSessionListing, type ClaudeSessionListingResult } from "../domain/background-held-seat.js";

export const CLAUDE_LISTING_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 1_048_576;

/** The variables the child may inherit. Everything else is dropped. */
export const CLAUDE_LISTING_ENV_ALLOWLIST = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "TMPDIR"] as const;

/** The scrubbed environment for one listing: the allowlist from `source`, the config home pinned, autoupdate off. Pure. */
export function claudeListingEnv(source: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of CLAUDE_LISTING_ENV_ALLOWLIST) {
    const value = source[name];
    if (typeof value === "string") env[name] = value;
  }
  env["CLAUDE_CONFIG_DIR"] = home;
  env["DISABLE_AUTOUPDATER"] = "1";
  return env;
}

/** Translates the command's stdout. A background row with no usable id or folder makes the whole listing unknown: it could be the one that matters. Pure. */
export function parseClaudeAgentsJson(stdout: string, home: string): ClaudeSessionListingResult {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { return { status: "unknown", reason: "the listing is not JSON" }; }
  if (!Array.isArray(parsed)) return { status: "unknown", reason: "the listing is not a JSON array" };
  const sessions: BackgroundSession[] = [];
  let notPlain = 0;
  for (const row of parsed) {
    if (typeof row !== "object" || row === null) return { status: "unknown", reason: "a row of the listing is not an object" };
    const record = row as ClaudeAgentRecord;
    if (record.kind !== "background") continue;
    const { id, sessionId, cwd } = record;
    if (typeof id !== "string" || id === "" || typeof sessionId !== "string" || sessionId === "" || typeof cwd !== "string" || !path.isAbsolute(cwd)) {
      return { status: "unknown", reason: "a background row has no usable id, sessionId or absolute cwd" };
    }
    if (!PLAIN_BACKGROUND_ID.test(id) || !PLAIN_BACKGROUND_ID.test(sessionId)) { notPlain++; continue; }
    sessions.push({ id, sessionId, cwd, home });
  }
  // The anti-corruption point: an id is text the CLI printed, and it ends up in a notice a person reads. A row whose id is not plain could be the one that
  // holds the seat, so it is not dropped; the whole listing is unknown, and the reason counts the rows without repeating what they said.
  if (notPlain > 0) return { status: "unknown", reason: `${String(notPlain)} background row${notPlain === 1 ? "" : "s"} of the listing ${notPlain === 1 ? "has" : "have"} an id or session id outside the plain charset (not repeated here)` };
  return { status: "ok", sessions };
}

export type ExecFileLike = (file: string, args: readonly string[], options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; cwd: string }) => Promise<string>;

const realExecFile: ExecFileLike = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, [...args], { ...options, encoding: "utf8", windowsHide: true }, (err, stdout) => {
    if (err) reject(new Error(err.message));
    else resolve(stdout);
  });
});

export interface ClaudeAgentsListingOptions {
  /** The daemon's own environment (the allowlist is taken from it). */
  env?: NodeJS.ProcessEnv;
  /** The binary: the program of the Claude runtime (`programOfNative("claude-code")`), a fixed name looked up on the child's PATH. The composition root names it; this adapter spells no vendor. */
  binary: string;
  cwd?: string;
  timeoutMs?: number;
  exec?: ExecFileLike;
}

export function claudeAgentsListing(options: ClaudeAgentsListingOptions): ClaudeSessionListing {
  const exec = options.exec ?? realExecFile;
  return {
    async list(home) {
      try {
        const stdout = await exec(options.binary, ["agents", "--json"], {
          env: claudeListingEnv(options.env ?? process.env, home), timeout: options.timeoutMs ?? CLAUDE_LISTING_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, cwd: options.cwd ?? path.parse(process.cwd()).root,
        });
        return parseClaudeAgentsJson(stdout, home);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const newline = message.indexOf("\n");
        const detail = err instanceof Error && newline !== -1 ? message.slice(0, newline) : message;
        return { status: "unknown", reason: `claude agents --json failed: ${detail}` };
      }
    },
  };
}

// Unvalidated wire or storage fields remain unknown until their existing checks.
type ClaudeAgentRecord = Record<string, unknown> & Partial<Record<"kind", unknown>>;
