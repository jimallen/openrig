import { ACTIVITY_ENDPOINT_POLICY, readCredentialFile } from "@openrig/daemon/credential-file";
import { guidedRedirectPolicy, safeCredentialFetch, type CredentialProtection } from "@openrig/daemon/credential-transport";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { shellWord } from "@openrig/daemon/command-text";
import { connectionErrorCode, formatDaemonHostForUrl, requestProvablyNotSent } from "../client.js";
import { asPlainRecord, printJsonRefusal, printRefusalHint, refusalHintLine } from "../daemon-refusal.js";
import { ownDaemonEndpoint } from "../own-daemon-endpoint.js";
import { displayHostUrl, redactHostUrlInText } from "@openrig/daemon/host-url-display";

export interface StartupProofDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  protection?: CredentialProtection;
}

export interface StartupProofSubmitResult {
  ok: true;
  oriented: "verified";
  nodeId: string;
  challengeId: string;
}

/**
 * workspaces-o9o.169: the startup proof is a write (the daemon records the seat as oriented), sent by raw fetch. When its
 * reply is lost the outcome is UNKNOWN and `recheck` names the exact re-read; only a failure that proves nothing was sent
 * (requestProvablyNotSent) says "was not sent".
 */
export class StartupProofTransportError extends Error {
  readonly outcome: "not-sent" | "unknown";
  readonly recheck: string;
  constructor(message: string, outcome: "not-sent" | "unknown", recheck: string) {
    super(message);
    this.outcome = outcome;
    this.recheck = recheck;
    this.name = "StartupProofTransportError";
  }
}

export class StartupProofRefusalError extends Error {
  readonly refusalBody: unknown;
  constructor(message: string, refusalBody: unknown) {
    super(message);
    this.refusalBody = refusalBody;
    this.name = "StartupProofRefusalError";
  }
}

interface Endpoint {
  baseUrl: string;
}

function first(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

export function resolveStartupProofEndpoint(deps: StartupProofDeps = {}): Endpoint | null {
  const env = deps.env ?? process.env;
  const home = first(env["OPENRIG_HOME"], env["RIGGED_HOME"]) ?? path.join(os.homedir(), ".openrig");
  let baseUrl = first(env["OPENRIG_URL"], env["RIGGED_URL"]);

  if (!baseUrl) {
    try {
      // workspaces-o9o.151: under the daemon's credential rule; a refused file gives nothing, like an absent one.
      const read = readCredentialFile(path.join(home, "activity-endpoint.json"), ACTIVITY_ENDPOINT_POLICY);
      const endpoint = (read.ok ? JSON.parse(read.content) : {}) as Record<string, unknown>;
      baseUrl ??= first(endpoint["baseUrl"]);
    } catch {
      // File discovery is best-effort; env and host/port fallback may still work.
    }
  }

  if (!baseUrl) {
    const port = first(env["OPENRIG_PORT"], env["RIGGED_PORT"]);
    const host = first(env["OPENRIG_HOST"], env["RIGGED_HOST"]);
    if (port && host) baseUrl = `http://${formatDaemonHostForUrl(host)}:${port}`;
    else if (port && /^[0-9]+$/.test(port)) {
      // workspaces-06u5 N1: with no host named, this home's daemon listens where its own bind rule puts it (this host's tailnet
      // address; a test home's loopback test listener), never on a loopback default. With no tailnet address there is none yet.
      const endpoint = ownDaemonEndpoint({
        port: Number(port),
        bindHost: first(env["OPENRIG_BIND_HOST"]) ?? undefined,
        testListener: env["OPENRIG_TEST_LISTENER"],
        openrigHome: home,
      });
      if (endpoint.kind !== "none") baseUrl = endpoint.url;
    }
  }

  return baseUrl ? { baseUrl } : null;
}

export async function submitStartupProof(
  input: { challengeId: string; answer: string },
  deps: StartupProofDeps = {},
): Promise<StartupProofSubmitResult> {
  const env = deps.env ?? process.env;
  const fetchImpl = safeCredentialFetch(deps.fetchImpl ?? fetch, deps.protection, {
    trustLoopback: true,
    redirectPolicy: guidedRedirectPolicy,
  });
  const endpoint = resolveStartupProofEndpoint(deps);
  if (!endpoint) {
    throw new Error("OpenRig startup proof endpoint is unavailable");
  }

  const session = first(env["OPENRIG_SESSION_NAME"], env["RIGGED_SESSION_NAME"]);
  const recheck = session
    ? `rig ps --nodes --session ${shellWord(session)} --json --fields canonicalSessionName,oriented`
    : "rig ps --nodes -A --json --fields canonicalSessionName,oriented";
  const transportFailure = (err: unknown, notSent: boolean): StartupProofTransportError => {
    const msg = err instanceof Error ? err.message : String(err);
    const cause = connectionErrorCode(err);
    const detail = redactHostUrlInText(`${msg}${cause && !msg.includes(cause) ? ` (${cause})` : ""}`, endpoint.baseUrl);
    return notSent
      ? new StartupProofTransportError(`startup_proof was not sent to ${displayHostUrl(endpoint.baseUrl)}: ${detail}`, "not-sent", recheck)
      : new StartupProofTransportError(`startup_proof outcome is UNKNOWN: the request may have reached ${displayHostUrl(endpoint.baseUrl)}, and no reply came back: ${detail}`, "unknown", recheck);
  };
  let res: Response;
  let text: string;
  try {
    res = await fetchImpl(new URL("/api/activity/hooks", endpoint.baseUrl).toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        eventFamily: "startup_proof",
        sessionName: first(env["OPENRIG_SESSION_NAME"], env["RIGGED_SESSION_NAME"]),
        nodeId: first(env["OPENRIG_NODE_ID"], env["RIGGED_NODE_ID"]),
        runtime: first(env["OPENRIG_RUNTIME"], env["RIGGED_RUNTIME"]),
        challengeId: input.challengeId,
        answer: input.answer,
      }),
    });
  } catch (err) {
    throw transportFailure(err, requestProvablyNotSent(err));
  }
  try {
    text = await res.text();
  } catch (err) {
    // The daemon answered, so the request arrived; only the reply was lost.
    throw transportFailure(err, false);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { ok: false, error: text };
  }
  const parsedRecord = asPlainRecord(parsed);
  if (refusalHintLine(parsed) !== null) {
    const message = parsedRecord && "error" in parsedRecord
      ? String(parsedRecord["error"])
      : text;
    throw new StartupProofRefusalError(`startup_proof rejected: ${String(res.status)} ${message}`, parsed);
  }
  if (!res.ok) {
    const message = parsedRecord && "error" in parsedRecord
      ? String(parsedRecord["error"])
      : text;
    throw new Error(`startup_proof rejected: ${String(res.status)} ${message}`);
  }
  return parsed as StartupProofSubmitResult;
}

export function startupProofCommand(depsOverride?: StartupProofDeps): Command {
  const cmd = new Command("startup-proof")
    .description("Submit and inspect startup orientation proof");

  cmd.command("submit")
    .description("Submit this seat's startup proof through the authenticated OpenRig activity hook")
    .requiredOption("--challenge-id <id>", "Startup challenge id from the startup prompt")
    .requiredOption("--answer <answer>", "Expected answer from the startup prompt")
    .option("--json", "Print raw JSON response")
    .action(async (opts: { challengeId: string; answer: string; json?: boolean }) => {
      try {
        const result = await submitStartupProof({ challengeId: opts.challengeId, answer: opts.answer }, depsOverride);
        if (opts.json) {
          console.log(JSON.stringify(result));
        } else {
          console.log(`startup_proof: ${result.oriented}`);
          console.log(`node_id: ${result.nodeId}`);
          console.log(`challenge_id: ${result.challengeId}`);
        }
      } catch (err) {
        if (err instanceof StartupProofRefusalError && opts.json && printJsonRefusal(err.refusalBody)) {
          return;
        }
        console.error(err instanceof Error ? err.message : String(err));
        if (err instanceof StartupProofRefusalError) {
          printRefusalHint(err.refusalBody);
        }
        if (err instanceof StartupProofTransportError) {
          console.error(err.outcome === "unknown"
            ? `  Re-read with '${err.recheck}' before submitting again: the daemon may already have recorded it.`
            : "  Check the daemon with 'rig daemon status', then submit again.");
        }
        process.exitCode = 1;
      }
    });

  return cmd;
}
