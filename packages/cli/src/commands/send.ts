import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Command } from "commander";
import { resolveEffectiveHost } from "../host-selection.js";
import { DaemonClient, DaemonConnectionError, DaemonResponseError, DaemonTimeoutError, transportErrorMayHaveArrived } from "../client.js";
import { retryableUnsentStall, retryUnsentStall } from "../unsent-stall.js";
import { daemonResponseExitCode, formatHumanRefusal, isDaemonResponseError, isDaemonResponseOk, isDaemonServerError, isUnconfirmedAcceptance, printHumanHealthRefusal, printJsonRefusal, printRefusalHint, refusalHintLine, refusalHintLines, reportGuidedRedirect } from "../daemon-refusal.js";
import { getDaemonStatus, getDaemonUrl, fetchSelfHostId, resolveOriginSelfHostId } from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { loadHostRegistry, resolveHost, hostDisplayTarget, type HttpHostEntry } from "../host-registry.js";
import { runCrossHostCommand, type RunCrossHostCommandOpts } from "../cross-host-executor.js";
import { emitCrossHostError, emitCrossHostFailure, emitRemoteHttpFailure } from "../cross-host-cli-helpers.js";
import { resolveCrossHostTarget } from "../cross-host-target.js";
import { runRemoteHttpOp, type RemoteHostDeps } from "../remote-host-ops.js";
import { readOpenRigEnv } from "../openrig-compat.js";
import { resolveOperatorLabel, resolveRelayedShellOrigin, resolveSenderSession, SENDER_FALLBACK } from "../sender-identity.js";
import { COMPOSER_PROMPT_CLASS } from "@openrig/daemon/composer-prompts";
import { transportFanoutBudgetMs, transportSendBudgetMs } from "@openrig/daemon/transport-budget";
import { reportContextResolutionError, resolveContextRef, walkSizedWarning } from "../context-resolve.js";
import { replaceKeyLines } from "../lib/replace-key-report.js";
import { setOff, shellWord } from "@openrig/daemon/command-text";

/** The shared composer glyph set (Claude `❯`, Codex `›`, Codex 0.153 `»`) from the daemon's
 * composer-prompts surface, so the CLI staged check can never disagree with the daemon guard. */
const PROMPT_LINE_PATTERN = new RegExp(`^\\s*[${COMPOSER_PROMPT_CLASS}]`);
const URGENCY_UNCONFIRMED = "urgency unconfirmed: the far daemon may have queued this as routine";

/**
 * Wrap a `rig send` body with an email-style envelope so the recipient
 * pane has both the sender's identity and a copy-pasteable reply hint.
 * Cross-host sends do NOT wrap locally: the remote rig wraps when it
 * runs the same command, and double-wrapping would nest envelopes.
 *
 * V0.3.1 slice 23 parity contract: `packages/daemon/src/lib/pane-envelope.ts`
 * exports `wrapPaneEnvelope` with BYTE-IDENTICAL output for domain-valid scopes.
 * P18 (deletion atom) REVERSES A1: an env-less `rig send`/`broadcast` no longer
 * refuses at the seat boundary — it DELIVERS carrying the honest `<unknown sender>`
 * fallback (the daemon half delivers-and-labels the header-absent write, so the
 * marker reaches the pane instead of a downstream 401). So this twin RE-GAINS the
 * fallback branch and is byte-identical with wrapPaneEnvelope for valid scopes,
 * with both resolved and undefined senders. The implementations live in separate
 * packages because cli + daemon don't cross-import today. If you update this
 * function, update wrapPaneEnvelope in lockstep.
 */
/** Send/broadcast header metadata received from a daemon, including older wire shapes.
 *  Valid scopes render the same bytes as the daemon's pane-envelope projection. */
export interface EnvelopeScope {
  kind: "dm" | "multi" | "rig-broadcast" | "topology";
  recipients?: string[];
  rig?: string;
  seats?: number;
}
export interface EnvelopeMeta {
  /** ISO-8601, stamped ONCE at transport send-time; render READS it, never re-derives. */
  stampISO?: string;
  scope?: EnvelopeScope;
  /** GHOST-STAGE (g): the SENDER's atom-B occupant generation-uuid, stamped ONCE at transport.
   *  ABSENT ⇒ UNKNOWN → the render OMITS the suffix (never forges). Twin of pane-envelope's field. */
  genUuid?: string;
}

/** The To-line projection + anti-storm scale (header-alone distinguishability). */
export function renderToLine(recipient: string, scope?: EnvelopeScope): string {
  if (!scope || scope.kind === "dm") return `To: ${recipient}`;
  if (scope.kind === "multi") return `To: ${(scope.recipients ?? [recipient]).join(", ")}`;
  if (scope.kind === "rig-broadcast") return `To: broadcast to ${scope.rig ?? "unknown"} (${scope.seats !== undefined ? String(scope.seats) : "?"} seats)`;
  return "To: broadcast to topology";
}

/** Short glanceable stamp MM-DD HH:MMZ from the transport ISO. */
export function renderShortStamp(stampISO: string): string {
  return `${stampISO.slice(5, 7)}-${stampISO.slice(8, 10)} ${stampISO.slice(11, 16)}Z`;
}

export function wrapSendBody(
  sender: string | undefined,
  recipient: string,
  body: string,
  meta?: EnvelopeMeta,
): string {
  // P18 DELIVER-AND-LABEL: an env-less dispatch no longer refuses; the CLI RE-GAINS the honest
  // `<unknown sender>` fallback so an unattributable send is DELIVERED with a truthful marker (the daemon
  // half delivers-and-labels the header-absent write — no laundering, no downstream 401). Byte-identical
  // with the daemon twin wrapPaneEnvelope across the full input domain.
  //
  // FOUNDER ROOT INVARIANT (2026-08-27, supersedes 51-09 incr 3 always-suffix): the sender
  // renders EXACTLY AS RECEIVED — bare member@rig locally (copy-paste reply hint), and a
  // cross-host caller constructs the origin triple at the forwarding boundary before wrapping.
  const senderLabel = sender && sender.trim().length > 0 ? sender : SENDER_FALLBACK;
  const header = [`From: ${senderLabel}`, renderToLine(recipient, meta?.scope)];
  if (meta?.stampISO) {
    // GHOST-STAGE (g): the sender's occupant generation rides the Sent: line as a short suffix
    // (first8 of the uuid — discriminates at per-node scale; the ledger keeps the full uuid for
    // exact joins). ABSENT gen ⇒ OMIT the suffix entirely — never "gen unknown", never a forged
    // value. The suffix is positionally bound to the Sent: header line (a body line, always after
    // the first "---", can contain " · gen …" but cannot inject a Sent: line — containment).
    const genSuffix = meta.genUuid && meta.genUuid.length > 0 ? ` · gen ${meta.genUuid.slice(0, 8)}` : "";
    header.push(`Sent: ${renderShortStamp(meta.stampISO)}${genSuffix}`);
  }
  const reply = senderLabel.endsWith("@external")
    ? `↩ Reply if needed: rig queue create --destination ${senderLabel} --body '...' --verify`
    : `↩ Reply: rig send ${senderLabel} '...'`;
  return [...header, "---", body, "---", reply].join("\n");
}

/**
 * 1b45cf21 — remediation after an ACTUAL transport failure, in the repo's
 * fact / consequence / action shape (`daemon-lifecycle.ts:61-73`).
 *
 * Deliberately NOT `daemonNotRunningError()`: that helper's text ("Daemon not
 * running." + restart advice) is the probe-derived claim qitem-c113bd41
 * removed. The SHAPE is reused; the TEXT is not.
 *
 * A `DaemonConnectionError` proves the resolved target was UNREACHABLE — not
 * why. Daemon down, wrong port, wrong host, firewall, and a wedged event loop
 * are all live explanations, so the action stays diagnostic and asserts no
 * daemon state. It also refuses to oversell `rig status`: with an env URL set,
 * that command's own probe can report `stopped` for a mere timeout
 * (`daemon-lifecycle.ts:575-585`) — the same false-stopped class this slice
 * exists to remove — so the copy names that limitation instead of hiding it,
 * and gates `rig daemon start` behind operator confirmation.
 *
 * Shared by both local paths so single-seat and fan-out remediation are
 * IDENTICAL BY CONSTRUCTION rather than by hand-maintained duplication.
 */
/**
 * workspaces-o9o.169: the exact re-reads of a send's or broadcast's effect, one `rig capture` per target: a session, each
 * session of a --to list, or the rig/pod a fan-out named. Empty for a broadcast to every rig, which no single capture covers.
 */
export function captureRechecks(target: { session?: string; to?: readonly string[] | undefined; rig?: string | undefined; pod?: string | undefined }): string[] {
  if (target.session) return [`rig capture ${shellWord(target.session)}`];
  if (target.to && target.to.length > 0) return target.to.map((s) => `rig capture ${shellWord(s)}`);
  const scope = [target.rig ? `--rig ${shellWord(target.rig)}` : "", target.pod ? `--pod ${shellWord(target.pod)}` : ""].filter(Boolean).join(" ");
  return scope ? [`rig capture ${scope}`] : [];
}

const NOT_SENT_STALL_EXIT = 75;
/**
 * workspaces-5zkyt: with --verify, the text reached the target's prompt and was seen there, but it is still staged, or whether it was
 * submitted is unknown. Its own code, so a caller knows not to send the text again. Only 75 proves that nothing was sent; 1 and 2 do not.
 */
const STAGED_NOT_SUBMITTED_EXIT = 76;

function printTransportFailure(err: DaemonConnectionError, opts?: { json?: boolean | undefined; rechecks?: readonly string[] }): void {
  // Remediation values are defined ONCE; the human path adds its two-space
  // indentation at render so the existing three-line output stays byte-identical,
  // while the --json envelope carries the clean strings. Same
  // {error:{fact,consequence,action}} shape as printDaemonNotRunning
  // (daemon-lifecycle.ts) so an agent on the --json path gets a parseable record
  // instead of empty stdout plus human prose on stderr.
  const fact = err.message;
  // B8-2 (shape 73ee4b25): a TIMEOUT is delivery-UNCONFIRMED — the daemon may have
  // received AND delivered (two seats proved delivery-after-"not sent" live). Only a
  // hard connection failure earns the "was not sent" consequence.
  // workspaces-o9o.169: so is a connection that dropped after the request may have reached the daemon (writeOutcome
  // unknown); only a failure that proves nothing was sent (refused, unresolved) earns "was not sent".
  const timedOut = err.writeOutcome === "unknown" || transportErrorMayHaveArrived(err);
  const stalled = retryableUnsentStall(err);
  const consequence = timedOut
    ? "Delivery UNCONFIRMED — the daemon may have received and delivered the message."
    : stalled ? "NOT SENT — The message was not sent. Bounded retries exhausted." : "The message was not sent.";
  const action = timedOut
    ? `Reconcile by EFFECT before any resend: check the pane/target for the message (${
      opts?.rechecks && opts.rechecks.length > 0 ? opts.rechecks.map((c) => setOff(c)).join(", ") : `${setOff("rig ps -A")}, then ${setOff("rig capture --rig <rig>")} for each rig`
    }). ` +
      "A resend without checking risks a duplicate. Then 'rig daemon status' for the probe picture."
    : stalled ? "Retry the send, or report the failure through the queue if it persists." : "Inspect the configured target with 'rig status'; a failed health probe does not prove the daemon is stopped. " +
      "If the target is wrong, check OPENRIG_URL / RIGGED_URL or daemon.host + daemon.port. " +
      "If the daemon is confirmed stopped, run 'rig daemon start'.";
  if (opts?.json) {
    console.log(JSON.stringify({ error: { fact, consequence, action } }));
    return;
  }
  console.error(fact);
  console.error(`  ${consequence}`);
  console.error(`  ${action}`);
}

/** Reject content that cannot communicate anything, before a transport call. */
/** The envelope's stamp: a message under a caller's id has none, because a repeat under the id must be the same bytes. */
function stampMeta(id: string | undefined): { stampISO?: string } {
  return id === undefined ? { stampISO: new Date().toISOString() } : {};
}

export function refuseEmptyMessage(body: string, verb: "send" | "broadcast", json = false): boolean {
  if (body.trim().length > 0) return false;
  const fact = `rig ${verb}: message is empty or whitespace-only.`;
  const consequence = "The message transport did not run and nothing was delivered.";
  const action = "Check whether shell backtick or $() substitution collapsed the argument, or whether a --body-file/stdin source resolved to 0 bytes; provide non-empty content.";
  if (json) {
    console.log(JSON.stringify({ ok: false, error: { fact, consequence, action } }));
  } else {
    console.error(`Error: ${fact}\n${consequence}\n${action}`);
  }
  process.exitCode = 1;
  return true;
}

/** qitem-c113bd41 — the LOCAL send target. The status probe is advisory,
 *  never authoritative: a busy/wedged daemon fails the probe while the
 *  transport would succeed (the false-daemon-down incident). Resolution:
 *  the configured env alias FIRST (exact string, custom port preserved;
 *  OPENRIG_URL wins over legacy RIGGED_URL), else the status/state-derived
 *  host:port when the probe found one, else the configured file/default
 *  target (arg-less DaemonClient resolution).
 *  The ACTUAL transport call decides success — its DaemonConnectionError
 *  is the honest failure surface.
 *
 *  ff13bcdf — the probe is taken LAZILY, by this resolver, because an
 *  explicit env alias already determines the target: probing first cost
 *  ~818ms (instantly-failing probe) to ~2.05s (timeout-shaped: 5x250ms
 *  bounds + 4x200ms backoff) of pure latency on the incident path, then
 *  threw the result away at the first branch. Owning the probe here also
 *  keeps the single-seat and fan-out callers from having to sequence it
 *  identically in two places. */
async function resolveLocalDaemonTarget(deps: SendDeps): Promise<{ url: string; healthRefusal?: Record<string, unknown> }> {
  const envUrl = readOpenRigEnv("OPENRIG_URL", "RIGGED_URL");
  // workspaces-06u5 F2: OPENRIG_URL as this home means it (the client's own resolver): a pre-upgrade seat's loopback address is
  // this home's daemon, and a refused one gives the no-daemon address, whose client names the cause before sending.
  if (envUrl) return { url: new DaemonClient().baseUrl };
  const status = await getDaemonStatus(deps.lifecycleDeps);
  if (status.healthRefusal) return { url: new DaemonClient().baseUrl, healthRefusal: status.healthRefusal };
  if (status.state === "running" && status.port !== undefined) return { url: getDaemonUrl(status) };
  // Configured-target resolution reused verbatim from the arg-less
  // DaemonClient (env alias > ConfigStore file > default) — never a
  // hardcoded literal, so a config-file custom daemon.host/port is honored.
  return { url: new DaemonClient().baseUrl };
}

function reportLocalHealthRefusal(
  localTarget: { healthRefusal?: Record<string, unknown> },
  json?: boolean,
): boolean {
  if (!localTarget.healthRefusal) return false;
  if (json) return printJsonRefusal(localTarget.healthRefusal);
  return printHumanHealthRefusal({ healthRefusal: localTarget.healthRefusal });
}

/**
 * OPR.0.4.3.30 — Commander collector for `--to`: accepts BOTH a comma-list
 * (`--to a,b`) and repetition (`--to a --to b`), accumulating into one array.
 * Blank entries are dropped so a trailing comma is harmless.
 */
function collectSessions(value: string, previous: string[]): string[] {
  const parts = value.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  return previous.concat(parts);
}

/**
 * Read the message text for `--file <path>` (`-` = stdin). UTF-8, decoded strictly (invalid bytes
 * are an error, never silently replaced) with the BOM kept, so the text is the file's bytes exactly:
 * a trailing newline is preserved, as it is for a positional that carries one. Nothing is
 * interpreted — the bytes never pass through a shell.
 */
async function readMessageSource(source: string, deps: SendDeps): Promise<string> {
  const decode = (buf: Uint8Array): string => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  if (source === "-") {
    if (deps.readStdin) return deps.readStdin();
    if (process.stdin.isTTY) throw new Error("stdin is a terminal. Pipe the text in or use a heredoc: rig send <session> --file - <<'EOF'");
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin as AsyncIterable<Buffer | string>) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    return decode(Buffer.concat(chunks));
  }
  return deps.readTextFile ? deps.readTextFile(source) : decode(readFileSync(source));
}

export interface SendDeps extends StatusDeps {
  /** Test seams for `--file`: default to the real filesystem / process stdin. */
  readTextFile?: (path: string) => string;
  readStdin?: () => Promise<string>;
  /**
   * Cross-host hooks. Both default to the production loaders/executors; tests
   * inject in-package mocks so no real ssh / no real ~/.ssh / no real network
   * is touched.
   */
  hostRegistryLoader?: () => ReturnType<typeof loadHostRegistry>;
  crossHostRun?: (
    host: Parameters<typeof runCrossHostCommand>[0],
    argv: readonly string[],
    opts?: RunCrossHostCommandOpts,
  ) => ReturnType<typeof runCrossHostCommand>;
}

export function sendCommand(depsOverride?: SendDeps): Command {
  const cmd = new Command("send").description("Send a message to an agent's terminal");
  const getDeps = (): SendDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };

  cmd
    // OPR.0.4.3.30 — both positionals are optional so the message can stand alone with a
    // targeting flag (`rig send --pod x "text"`). Disambiguated in the action: with a
    // targeting flag the FIRST positional IS the message; without one it's `<session> <text>`.
    .argument("[session]", "Target session name for a single-seat send (e.g. dev-impl@my-rig)")
    .argument("[text]", "Message text to send")
    .option("--to <sessions>", "Multi-recipient: comma-list or repeated (--to a,b or --to a --to b)", collectSessions, [] as string[])
    .option("--pod <name>", "Send to every seat in a pod (fan-out, per-recipient results)")
    .option("--rig <name-or-id>", "Send to every seat in a rig, named by name or id (fan-out, per-recipient results)")
    .option("--verify", "Verify pane only delivery by checking content after send")
    .option("--force", "Back-compat no-op: a mid-task/busy pane already sends-with-advisory by default; --force never bypasses the interactive-prompt/permission guard")
    .option("--wait-for-idle <seconds>", "Wait until the target is explicitly idle before sending")
    .option("--raw", "Send exact text/keystrokes without the From/To messaging envelope (still guarded against interactive prompts)")
    .option("--dangerously-interact", "DANGEROUS: type an answer as keystrokes into an interactive prompt (implies --raw; requires --reason). Send a lone Enter with $'\\r'; it requires a detected prompt. Enter is otherwise added only for the complete visibly staged answer.")
    .option("--reason <text>", "Why the prompt is being driven (required with --dangerously-interact; recorded in the audit log)")
    .option("--host <id>", "Send on a remote host declared in ~/.openrig/hosts.yaml (ssh hosts shell out; http hosts go CLI-direct to the remote daemon)")
    .option("--from <session>", "DEPRECATED + IGNORED (P21 I4). The rendered From:/actor now DERIVES from the transport identity ($OPENRIG_SESSION_NAME, stamped as X-OpenRig-Session) — never a caller-supplied string, which was specimen-5's forgeable surface. Cross-host origin is carried by the relay re-stamping from its authenticated context.")
    .option("--context <ref>", "Deliver a context pack by its path-like ref (e.g. packs/compaction-restore). The resolved content is sent; an oversized ref is flagged as 'walk-sized'.")
    .option("--file <path>", "Read the message text from a file (UTF-8; '-' reads stdin) instead of a positional argument. Bytes are sent exactly, never shell-interpreted: use it with a quoted heredoc for any text containing $(...), backticks, or a leading '---'.")
    .option("--urgent", "Urgent: goes ahead of the seat's routine messages not yet tried. A working Codex seat can take either priority inside its current turn; a draft, a dialog or an unreadable screen still holds it. On a fan-out every recipient's message is urgent; across hosts the far daemon carries it, and a far build older than this flag takes the message as routine.")
    .option("--id <id>", "Name this message's id. A repeat under the same id is the same message: one row, one more attempt. It must be the same text, and it carries no Sent stamp, so every attempt is the same bytes. Until the seat has a gate, a repeat is typed again.")
    .option("--replace-key <key>", "Replace your own earlier message to this seat that carries the same key and has not left yet (a status line you keep current, say). A message already sent, or held by a delivery attempt, is never replaced; the answer says which were and which were not. Single local seat only: the key does not cross hosts.")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
Examples:
  rig send dev-impl@my-rig --file - <<'EOF'
  Report with \`backticks\`, $(subshells), and ---dashes pass through literally.
  EOF
  rig send dev-impl@my-rig --file ./report.md
  rig send dev-impl@my-rig 'Context update: QA approved. Proceed.'
  rig send dev-impl@my-rig 'message' --verify
  rig send --to dev-impl@my-rig,dev-qa@my-rig 'message to two seats'
  rig send --pod dev 'message to the whole dev pod'
  rig send --rig my-rig 'message to the whole rig'
  rig send dev-impl@my-rig 'safe proof prompt' --wait-for-idle 30 --verify
  rig send dev-impl@my-rig 'Stop and read the spec.' --force
  rig send dev-impl@my-rig 'message' --json
  rig send --host remote-dev dev-impl@my-rig 'remote message' --verify
  rig send dev-impl@my-rig@vps-b 'host-qualified target sugar (suffix must be a registered host id)'
  rig send dev-impl@my-rig 'Build 42: tests running' --replace-key build-status

WARNING: never double-quote a body that contains backticks or $(...). The shell runs them
before rig sees the text (a double-quoted body once ran 'rig down'; ids vanish and 'command
not found' lines appear in the message).

SAFE TEXT: a multi-line body, or any body with backticks, $, quotes or a leading "---",
goes in a quoted heredoc: rig send <session> --file - <<'EOF' ... EOF (or --file <path>).
A short plain body goes in single quotes. A double-quoted positional is expanded by the
SHELL before rig sees it, so $(...) and backticks inside it EXECUTE (and a body starting
with "---" is parsed as an option). For content you did not write yourself, always use
--file. --file replaces the positional text (giving both is an error), works with every mode
(single seat, --to, --pod, --rig, --raw, --dangerously-interact, --host), and an empty or
unreadable file sends nothing. The file's bytes are sent exactly: a trailing newline is
kept, as it is for a positional that carries one (a heredoc ends in one, so the envelope
shows a blank line before its closing ---).

Targeting: a bare seat (single send), OR one of --to / --pod / --rig (fan-out).
Fan-out reports per-recipient results + an "N/M delivered" summary; one recipient's
guard refusal does NOT block the others. Each recipient gets its own From/To envelope.

The two-step send pattern (paste text, wait, submit Enter) is handled
automatically. By default a send is REFUSED only on POSITIVE evidence the target
is at an interactive prompt or permission block (so a message can never
select/approve another agent's prompt). When the target's activity CANNOT be
determined (unknown / missing / stale telemetry) the send PROCEEDS with an
advisory note — telemetry is advisory, not authority over whether agents can
communicate. Use --wait-for-idle to send only after explicit idle evidence. Use
--verify to confirm the message appeared in the pane only; it is not agent
acknowledgement.

A mid-task/busy target now sends-with-advisory by default (busy is not a block);
--force is a back-compat no-op and never bypasses the interactive-prompt/permission
guard. Use --raw to send exact text/keystrokes
without the From/To envelope (e.g. a slash command); it is still guarded. Use
--dangerously-interact --reason '<why>' to DELIBERATELY drive a prompt (select an
option or approve a permission) — the only override of the prompt guard; it
implies --raw and is audit-logged. The answer is typed as keystrokes: letters may
be menu shortcuts, and CR/ESC act as keys. An Enter is added only when the complete
answer is visibly staged in a recognized text input. Combining --verify with
--dangerously-interact never adds an automatic submit retry, even when the daemon
did not detect a prompt or did not report its disposition. Unknown consumption
is not a send failure.

Exit codes:
  0   Sent, or accepted and held for the seat (the output says which). With --verify, a
      note says so when the prompt could not be checked.
  1   Refused, failed, or unconfirmed: read the output before you send again. In a
      fan-out it means at least one recipient failed or could not be checked; the rows
      say which, and another recipient may still have the text.
  2   The daemon answered with a server error. The text may already be at the prompt:
      look with 'rig capture <session>' before you send again.
  75  NOT SENT: the daemon stalled before the message left this host. Safe to retry.
  76  Only with --verify: the text is at the target's prompt but was not submitted, or
      its submission is not confirmed. Do NOT resend it: a second send arrives twice.
      Look with 'rig capture <session>' (add --host <id> for a remote seat).

--host sends on a remote host declared in ~/.openrig/hosts.yaml. The host
entry's transport decides the path: ssh hosts run the same command via
single-hop ssh (SSH success is NOT verify success: the remote rig's
'Verified: yes/no' line is what counts and is surfaced verbatim); http hosts
(e.g. pair-registered) go CLI-direct to the remote daemon's send route — the
result and verify verdict are the REMOTE's, verbatim. A target of the form
agent@rig@host is sugar for --host when the suffix is a REGISTERED host id
(explicit --host > target sugar > persisted selection; a conflict between
--host and the sugar is an error).

--replace-key <key> closes your own earlier messages to the same seat under the same
key, as the new one is accepted, while they have not left: messages still waiting for
the seat. A message whose bytes have left (typed, pasted, written to the seat's inbox,
handed to another host) or that a delivery attempt holds right now is never replaced; the
answer names each one left alone and why. A replaced message is kept, closed, and names
the message that replaced it (${setOff("rig queue outbox-list <your seat>")}). The key is 1-128
letters, digits and . _ : @ / -, and is scoped to you, the seat and this host: it does
not cross hosts, and a send with no seat identity cannot use one. It needs a seat the
message pump serves and an ordinary message: --raw, --dangerously-interact, --host and
--to/--pod/--rig refuse it, and nothing is sent.`)
    .action(async (session: string | undefined, text: string | undefined, opts: { to?: string[]; pod?: string; rig?: string; verify?: boolean; force?: boolean; waitForIdle?: string; raw?: boolean; dangerouslyInteract?: boolean; reason?: string; host?: string | undefined; from?: string; context?: string; file?: string; id?: string; urgent?: boolean; replaceKey?: string; json?: boolean }) => {
      // OPR.0.4.6.MH1 FR-2: selected-host routing — explicit --host wins;
      // else the persisted selection feeds the SHIPPED --host path; no
      // selection = today exactly. OPR.0.4.6.MH4 §4: the raw flag is kept
      // so the single-seat target sugar can slot BETWEEN explicit and
      // selection (explicit > sugar > selection).
      const explicitHost = opts.host;
      opts.host = resolveEffectiveHost(opts.host);
      const waitForIdleMs = parseWaitForIdleMs(opts.waitForIdle);
      if (opts.force && waitForIdleMs !== undefined) {
        console.error("--wait-for-idle cannot be combined with --force");
        process.exitCode = 1;
        return;
      }
      if (waitForIdleMs === null) {
        console.error("--wait-for-idle must be a positive number of seconds");
        process.exitCode = 1;
        return;
      }
      // OPR.0.4.1.10 — the danger override requires a reason (for the audit) and cannot compose with
      // wait mode. Reject locally before contacting the daemon.
      if (opts.dangerouslyInteract && (!opts.reason || opts.reason.trim().length === 0)) {
        console.error("--dangerously-interact requires --reason \"<why>\" (recorded in the audit log)");
        process.exitCode = 1;
        return;
      }
      if (opts.dangerouslyInteract && waitForIdleMs !== undefined) {
        console.error("--dangerously-interact cannot be combined with --wait-for-idle");
        process.exitCode = 1;
        return;
      }

      // workspaces-mn5k: urgent means "now, inside the turn", which waiting for idle and driving a prompt both contradict.
      if (opts.urgent && (waitForIdleMs !== undefined || opts.dangerouslyInteract)) {
        console.error("--urgent cannot be combined with --wait-for-idle or --dangerously-interact.");
        process.exitCode = 1;
        return;
      }

      // workspaces-eb1z.2: the daemon holds the key's rules; an empty one, and the modes that can never honour one, are refused here first.
      if (opts.replaceKey !== undefined) {
        const keyRefusal = opts.replaceKey.length === 0 ? "--replace-key needs a key; an empty one names nothing."
          : opts.raw || opts.dangerouslyInteract ? "--replace-key applies to an ordinary message; --raw and --dangerously-interact cannot carry one."
          : null;
        if (keyRefusal) {
          console.error(`${keyRefusal} Nothing was sent.`);
          process.exitCode = 1;
          return;
        }
      }

      // OPR.0.4.3.30 — targeting-mode resolution. Exactly one of: a bare seat, --to, --pod, --rig.
      const toList = opts.to && opts.to.length > 0 ? opts.to : undefined;
      const fanModes = [toList ? "to" : null, opts.pod ? "pod" : null, opts.rig ? "rig" : null].filter(Boolean);
      if (fanModes.length > 1) {
        console.error("Choose exactly ONE target: a seat, --to, --pod, or --rig (not several).");
        process.exitCode = 1;
        return;
      }
      const isFanOut = fanModes.length === 1;
      if (isFanOut && opts.replaceKey !== undefined) {
        console.error("--replace-key applies to a single seat, not --to/--pod/--rig. Nothing was sent.");
        process.exitCode = 1;
        return;
      }

      // Slice-03 Atom 6b: --context is single-seat LOCAL in v1 (fan-out and
      // cross-host --context are follow-ons). Reject loudly rather than silently
      // dropping the requested context.
      if (opts.context && (isFanOut || opts.host)) {
        console.error("--context is supported on a single-seat LOCAL send in v1 (not with --to/--pod/--rig or --host).");
        process.exitCode = 1;
        return;
      }

      const deps = getDeps();

      // --file: the message text comes from a file/stdin instead of a positional, so the shell never
      // interprets it. Resolved BEFORE any transport call: every error here sends nothing. In fan-out the
      // first positional is the message; single-seat it is the second.
      let fileText: string | undefined;
      if (opts.file !== undefined) {
        const positionalText = isFanOut ? (session ?? text) : text;
        if (positionalText !== undefined) {
          console.error("Give the message text EITHER as a positional argument OR with --file, not both.");
          process.exitCode = 1;
          return;
        }
        if (opts.file.length === 0) {
          console.error("--file requires a path (or '-' for stdin).");
          process.exitCode = 1;
          return;
        }
        // Single-seat without a session falls through to the usage error below; do not consume stdin first.
        if (isFanOut || session !== undefined) {
          try {
            fileText = await readMessageSource(opts.file, deps);
          } catch (err) {
            console.error(`Cannot read message from ${opts.file === "-" ? "stdin" : `--file ${opts.file}`}: ${(err as Error).message}`);
            process.exitCode = 1;
            return;
          }
          if (fileText.trim().length === 0) {
            console.error(`--file ${opts.file === "-" ? "- (stdin)" : opts.file} is empty or whitespace-only; nothing was sent.`);
            process.exitCode = 1;
            return;
          }
        }
      }
      if (fileText !== undefined && !isFanOut) text = fileText;

      // P18 DELIVER-AND-LABEL — the seat boundary no longer refuses. Resolve the sender from the seat env
      // (OPENRIG_SESSION_NAME/RIGGED_SESSION_NAME; --from is deprecated + ignored); when it is unresolvable
      // the dispatch STILL proceeds carrying the honest `<unknown sender>` marker and a NULL actorSession —
      // never a forged actor. `seatSender` is therefore `string | undefined` and is threaded through every
      // dispatch path (fan-out, cross-host, single-seat). Mirrors the daemon half, which delivers-and-labels
      // the header-absent write (no 401): unverified is labelled unknown, never laundered to verified.
      const seatSender = resolveSenderSession();

      if (isFanOut) {
        // With a targeting flag the FIRST positional IS the message; a second positional (or a
        // bare seat name) means the caller mixed a single-seat and a fan-out target — reject.
        if (text !== undefined) {
          console.error("A bare seat name cannot be combined with --to/--pod/--rig. Provide only the message.");
          process.exitCode = 1;
          return;
        }
        const message = fileText ?? session;
        if (message === undefined) {
          console.error("Provide a message to send.");
          process.exitCode = 1;
          return;
        }
        if (refuseEmptyMessage(message, "send", Boolean(opts.json))) return;
        if (opts.host) {
          console.error("--host (cross-host) supports single-seat sends only; --to/--pod/--rig are local.");
          process.exitCode = 1;
          return;
        }
        if (waitForIdleMs !== undefined) {
          console.error("--wait-for-idle is not supported with a multi/pod/rig target (cumulative wait risks a client timeout). Send single-seat, or drop --wait-for-idle.");
          process.exitCode = 1;
          return;
        }
        await runFanOutSend({ toList, pod: opts.pod, rig: opts.rig, message, opts, deps, seatSender });
        return;
      }

      // --- Single-seat path (byte-identical to pre-0.4.3.30) ---
      // Atom 6b: --context supplies the payload, so <text> is optional with it.
      if (session === undefined || (text === undefined && !opts.context)) {
        console.error("Usage: rig send <session> <text>  (or rig send <session> --context <ref>, or --to/--pod/--rig <message> for fan-out)");
        process.exitCode = 1;
        return;
      }
      if (!opts.context) {
        if (text === undefined) {
          throw new Error("Expected message text when --context is not provided");
        }
        if (!(opts.dangerouslyInteract && text === "\r") && refuseEmptyMessage(text, "send", Boolean(opts.json))) return;
      }

      // The endpoint selects delivery; the local durable store identifies the origin.
      const localTarget = await resolveLocalDaemonTarget(deps);
      if (reportLocalHealthRefusal(localTarget, opts.json)) return;
      const localDaemonUrl = localTarget.url;
      const selfHostId = await fetchSelfHostId(deps.lifecycleDeps, localDaemonUrl);

      // OPR.0.4.6.MH4 §4 — the `agent@rig@host` target sugar (single-seat
      // only; the fan-out positional is message text). Suffix must match a
      // REGISTERED host id, else the target passes through unchanged and
      // the hint rides any later failure. Precedence: explicit --host >
      // sugar > persisted selection (already folded into opts.host above).
      // 51-09 incr 3: a suffix == this host's self-id strips-and-routes-home.
      const targetResolution = resolveCrossHostTarget(session, explicitHost, deps.hostRegistryLoader, selfHostId);
      if (!targetResolution.ok) {
        console.error(targetResolution.error);
        process.exitCode = 1;
        return;
      }
      session = targetResolution.target;
      const crossHostHint = targetResolution.hint;
      if (targetResolution.warning) console.error(targetResolution.warning);
      opts.host = explicitHost ?? targetResolution.sugarHost ?? opts.host;

      // Atom 6b QA fix (root cause): re-reject --context on the cross-host path
      // AFTER the agent@rig@host sugar host folds into opts.host. The early guard
      // runs before resolveCrossHostTarget, so it cannot see the sugar host — the
      // hole that let a sugar-form --context reach the remote argv (shipping a
      // literal null with no message, or silently dropping the context with one).
      // --context is single-seat LOCAL in v1; it is never handed to a remote send.
      if (opts.context && opts.host) {
        console.error("--context is supported on a LOCAL send in v1 (not with --host or an agent@rig@host cross-host target).");
        process.exitCode = 1;
        return;
      }
      // workspaces-eb1z.2: after the sugar host folds in, as --context above: the key is scoped to this host and does not cross.
      if (opts.replaceKey !== undefined && opts.host) {
        console.error(`--replace-key is scoped to this host and does not cross hosts; this send goes to ${opts.host}. Nothing was sent.`);
        process.exitCode = 1;
        return;
      }

      // --- Cross-host short-circuit (CLI-side; ssh shell-out or the MH-4 http branch; daemon untouched) ---
      if (opts.host) {
        // text is validated-defined here: --context is rejected with --host (above,
        // for both explicit and sugar forms), and the single-seat (no text && no
        // context) guard requires it on this path.
        if (text === undefined) {
          throw new Error("Expected message text for cross-host send");
        }
        const originId = await resolveOriginSelfHostId(deps.lifecycleDeps);
        await runCrossHostSend(opts.host, session, text, opts, deps, waitForIdleMs, crossHostHint, originId, seatSender);
        return;
      }

      // qitem-c113bd41 — the status probe is ADVISORY (target discovery
      // only); the actual transport is authoritative. A probe-timeout or
      // running/unhealthy verdict no longer refuses the send. ff13bcdf —
      // the resolver takes that probe lazily, and skips it entirely when an
      // explicit env alias already names the target.
      const client = deps.clientFactory(localDaemonUrl);
      // P21 I4: the rendered From: (specimen-5's forged surface) derives from the SEAT ENV, never
      // --from. --from is deprecated + ignored here (its cross-host origin-carry is superseded by the
      // relay re-stamping from its authenticated context). Env == the X-OpenRig-Session the DaemonClient
      // stamps, so the client-side From: + the body actor stay consistent with the daemon's derived actor.
      const senderSession = seatSender; // P18: seat env identity, or undefined → delivers-and-labels (unknown marker, null actor).
      // --raw (and --dangerously-interact, which implies it) send EXACT text with no messaging envelope.
      const raw = Boolean(opts.raw) || Boolean(opts.dangerouslyInteract);

      // Atom 6b: --context resolves a pack ref to its whole content (all-or-nothing
      // — a missing member aborts before any send) and delivers it. A message +
      // --context sends the message then the context, blank-line separated. An
      // oversized context surfaces the §4 walk-sized advisory.
      let payload = text ?? "";
      if (opts.context) {
        let resolved;
        try {
          resolved = await resolveContextRef(client, opts.context);
        } catch (err) {
          reportContextResolutionError(err, Boolean(opts.json));
          process.exitCode = 1;
          return;
        }
        payload = text && text.length > 0 ? `${text}\n\n${resolved.text}` : resolved.text;
        const warn = walkSizedWarning(resolved, session);
        if (warn && !opts.json) console.log(`Advisory: ${warn}`);
      }
      if (!(opts.dangerouslyInteract && payload === "\r") && refuseEmptyMessage(payload, "send", Boolean(opts.json))) return;
      // Send/broadcast header (ruling 03c35295): a directed `rig send` is a DM — stamp it at send-time
      // (Sent: MM-DD HH:MMZ) so transcripts are timestamped; the To line stays the single recipient.
      // workspaces-o9o.34: a shell's send relayed here over ssh carries the shell's own label and host, not this host's operator name.
      const relayed = senderSession || raw ? undefined : resolveRelayedShellOrigin();
      const outboundText = raw ? payload : wrapSendBody(senderSession ?? (relayed ? relayed.label : resolveOperatorLabel()), session, payload, stampMeta(opts.id));
      let res: { status: number; data: Record<string, unknown> };
      const deliveryId = opts.id ?? randomUUID();
      try {
        res = await retryUnsentStall(() => client.post<Record<string, unknown>>("/api/transport/send", {
          session, text: outboundText, deliveryId, verify: opts.verify, force: opts.force, waitForIdleMs,
          dangerouslyInteract: opts.dangerouslyInteract, reason: opts.reason, actorSession: senderSession ?? null,
          ...(relayed ? { origin: { host: relayed.host, sender: "unknown" } } : {}),
          ...(opts.urgent ? { urgent: true } : {}),
          ...(opts.replaceKey !== undefined ? { replaceKey: opts.replaceKey } : {}),
        }, transportRequestOptions(waitForIdleMs)));
      } catch (err) {
        if (err instanceof DaemonConnectionError) {
          // The REAL transport outcome, honestly surfaced (names the
          // configured target + the underlying error) — never the bare
          // probe-derived restart line. 1b45cf21 adds the actionable next
          // step after that real failure.
          printTransportFailure(err, { json: opts.json, rechecks: captureRechecks({ session }) });
          process.exitCode = retryableUnsentStall(err) ? NOT_SENT_STALL_EXIT : 1;
          return;
        }
        throw err;
      }

      // S3 wave-1 fix (r2 F2) & ob79.2 F1: guided refusal checks run BEFORE
      // outcome === "retained" and any output encoding or routing.
      if (reportGuidedRedirect(res, Boolean(opts.json))) return;
      if (opts.json && printJsonRefusal(res.data)) return;
      if (!opts.json && !isDaemonResponseError(res) && refusalHintLine(res.data) !== null) {
        console.error(formatHumanRefusal(res.data, res.status));
        printRefusalHint(res.data);
        process.exitCode = 1;
        return;
      }

      if (res.data["outcome"] === "retained") {
        const messageId = typeof res.data["messageId"] === "string" ? res.data["messageId"] : "";
        const warning = typeof res.data["warning"] === "string" ? res.data["warning"] : "";
        console.log(opts.json ? JSON.stringify(res.data) : `${res.data["reason"] === "handed_to_pump" ? `Accepted for ${session} (${messageId}).` : `Retained, not delivered to ${session}.`} ${warning}`);
        if (!opts.json && opts.replaceKey !== undefined) for (const line of replaceKeyLines(res.data, session, opts.replaceKey)) console.log(line);
        return;
      }

      // 43k2.54 F1: the daemon accepted the send but cannot say whether it landed (HTTP 202, ok false). Not "Sent to", not exit 0:
      // the unconfirmed verdict, and exit 1 as every other unconfirmed delivery.
      if (isUnconfirmedAcceptance(res)) {
        if (opts.json) console.log(JSON.stringify(res.data));
        else console.log(unconfirmedAcceptanceLine(res.data, session));
        process.exitCode = 1;
        return;
      }

      // effect truth — no path may report sent/delivered from the transport
      // return alone when --verify asked for consumption.
      let effect: EffectCheck | undefined;
      if (opts.verify && isDaemonResponseOk(res)) {
        effect = await classifyDeliveryEffect(localPaneEffectTransport(client), session, stagedIdentityFor(payload, outboundText), waitForIdleMs, res.data["promptInteraction"], opts.dangerouslyInteract);
      }

      if (opts.json) {
        // Round-2 F1: ONE verdict — a staged-unresolved envelope carries no
        // delivered claim beside the staged effect.
        const envelope = !effect
          ? res.data
          : effectUnresolved(effect)
            ? { ...res.data, ok: false, verified: false, outcome: unresolvedOutcome(effect), effectCheck: effect }
            : { ...res.data, effectCheck: effect };
        console.log(JSON.stringify(envelope));
        emitEffectWithheldHint(effect);
        const exitCode = daemonResponseExitCode(res);
        if (exitCode !== 0) process.exitCode = exitCode;
        if (effect && effectUnresolved(effect)) process.exitCode = unresolvedExitCode([effect]);
        return;
      }

      if (isDaemonResponseError(res)) {
        const error = res.data["error"] as string | undefined;
        console.error(error ?? `Send failed (HTTP ${String(res.status)})`);
        printRefusalHint(res.data);
        // MH-4 §4 loud-failure hint: the target was 3-part-shaped but its
        // suffix matched no registered host — name the near-miss.
        if (crossHostHint) console.error(`hint: ${crossHostHint}`);
        process.exitCode = isDaemonServerError(res) ? 2 : 1;
        return;
      }

      // workspaces-b36y review F2 and N7: a send that did not end consumed is no success. Unconfirmed (the recheck could not
      // read the pane): one line that says so, then the hint. Still staged (the text is at the prompt, or the one Enter was
      // refused): one line that says so, then the remedy. No "Sent to", "Verified", delivered or cleared line beside either.
      if (effect && effectUnresolved(effect)) {
        for (const line of effectHumanLines(effect, session)) console.log(line);
        const unconfirmedAdvisory = res.data["warning"] as string | undefined;
        if (unconfirmedAdvisory) console.log(`Advisory: ${unconfirmedAdvisory}`);
        process.exitCode = unresolvedExitCode([effect]);
        return;
      }

      console.log(`Sent to ${session}`);
      // OPR.0.4.3.28 correction — an `unknown`-telemetry send now PROCEEDS with a non-blocking
      // advisory (was a fail-closed refusal). Surface it on the human output, not only in --json.
      const advisory = res.data["warning"] as string | undefined;
      if (advisory) {
        console.log(`Advisory: ${advisory}`);
      }
      if (opts.verify && effect) {
        for (const line of verifiedHumanLines(res.data, effect, session)) console.log(line);
      }
    });

  return cmd;
}

/**
 * S3 (OPR.0.5.4.6) — the delivery-effect classification, run BEFORE any output
 * encoding or routing (r2 F2) so every encoder — human, JSON, fan-out — renders
 * the same effect truth. Runs the staged detector; a positive residual takes
 * the ONE guarded submit (types nothing, cannot double-deliver) and one
 * recheck, then stops. Pure classification: no printing here.
 */
type EffectCheck =
  | {
    checked: true; state: "staged";
    /** workspaces-pna8: submit-unanswered is a guarded Enter that got no answer (it may have pressed Enter): unconfirmed, never refused.
     *  workspaces-5zkyt: submit-not-sent is one that provably never left this host: the text is still at the prompt. */
    remedy: "submitted-cleared" | "submitted-still-staged" | "submit-refused" | "submit-not-sent" | "submitted-unconfirmed" | "submit-unanswered";
    detail?: string;
    /** workspaces-b36y: a refused recheck's own next step (the daemon body's what_to_do), shown with the unconfirmed verdict */
    whatToDo?: string;
    /** workspaces-clkz/hwzc: transport credential withholding reason when a redirect stripped the seat credential */
    withheldReason?: string;
  }
  | { checked: true; state: "no-staged-residual" }
  | { checked: false; why: string; whatToDo?: string; withheldReason?: string; stoppedAfterRefusal?: boolean };

/**
 * Round-2 F2 — ONE identity source for staged evidence AND submit safety: the
 * same bytes the guarded submit's precheck verifies decide what may count as
 * THIS send's staged evidence. The identity check runs BEFORE any placeholder
 * attribution (desk-binding refinement).
 */
interface StagedIdentity {
  /** the bytes the guarded submit verifies against the pane residual */
  expectedStagedText: string;
  /** their line count — the binding for a pasted-text placeholder */
  expectedLines: number;
  /** recognizable head of the user's payload (contained in any wrap), daemon-precheck normalization */
  payloadHead: string;
}

function stagedIdentityFor(payload: string, expectedStagedText: string): StagedIdentity {
  return {
    expectedStagedText,
    expectedLines: expectedStagedText.split("\n").length,
    payloadHead: payload.replace(/\s+/g, "").slice(0, 24),
  };
}

/**
 * workspaces-pna8: what the delivery-effect check needs from the host the pane lives on, in the check's own words: read
 * the pane, and send the one guarded Enter for this send's staged text. The local daemon and an http host each answer it
 * (the two adapters below), so a send to an http host runs the same check as a local one, over the endpoints both already
 * serve (build-arch ruling, .workspaces/handoffs/workspaces-pna8.md).
 */
interface PaneEffectTransport {
  capture(session: string, lines: number): Promise<PaneCapture>;
  submitStaged(session: string, identity: StagedIdentity, waitForIdleMs?: number): Promise<GuardedEnter>;
}

/** A pane read. `readable` is the host's own success; `detail` names the failure when the body names none. */
interface PaneCapture { readable: boolean; body: Record<string, unknown>; detail: string }

/** The one guarded Enter. `unanswered`: no answer came back, so the Enter may have been pressed. `unsent`: it provably never left. */
type GuardedEnter =
  | { kind: "accepted" }
  | { kind: "refused"; detail: string; whatToDo?: string; withheldReason?: string }
  | { kind: "unanswered"; detail: string }
  | { kind: "unsent"; detail: string };

/**
 * workspaces-5zkyt: a guarded Enter whose request failed, in the check's words. The text is at the prompt already, so the failure is the
 * Enter's alone and never the message's. Undefined for an error that is not the transport's, which stays the caller's to throw.
 */
function failedEnter(err: unknown): GuardedEnter | undefined {
  // Not its message: that ends by telling the reader to repeat the command, which would type the text a second time.
  if (err instanceof PeerUidUnverifiedError) return { kind: "unsent", detail: `the daemon's identity was not verified: ${err.reason}` };
  if (err instanceof DaemonConnectionError) {
    return { kind: err.provablyNotSent === true ? "unsent" : "unanswered", detail: err.message };
  }
  return err instanceof DaemonResponseError ? { kind: "unanswered", detail: err.message } : undefined;
}

function guardedEnterBody(session: string, identity: StagedIdentity): Record<string, unknown> {
  return { session, submitOnly: true, expectedStagedText: identity.expectedStagedText, expectedStagedLineCount: identity.expectedLines };
}

function bodyOf(data: unknown): Record<string, unknown> {
  return typeof data === "object" && data !== null && !Array.isArray(data) ? data as Record<string, unknown> : {};
}

function refusalFieldsOf(body: Record<string, unknown>): { whatToDo?: string; withheldReason?: string } {
  const whatToDo = typeof body["what_to_do"] === "string" && body["what_to_do"].trim() !== "" ? body["what_to_do"] : undefined;
  const withheldReason = typeof body["withheld_reason"] === "string" && body["withheld_reason"].trim() !== "" ? body["withheld_reason"] : undefined;
  return {
    ...(whatToDo !== undefined ? { whatToDo } : {}),
    ...(withheldReason !== undefined ? { withheldReason } : {}),
  };
}

function effectHintLines(effect: EffectCheck | undefined): string[] {
  if (!effect || (effect.checked && effect.state !== "staged")) return [];
  const body: Record<string, unknown> = {};
  if (effect.whatToDo !== undefined) body["what_to_do"] = effect.whatToDo;
  if (effect.withheldReason !== undefined) body["withheld_reason"] = effect.withheldReason;
  return Object.keys(body).length > 0 ? refusalHintLines(body) : [];
}

function hasEffectGuidance(effect: EffectCheck | undefined): boolean {
  return effectHintLines(effect).length > 0;
}

function emitEffectWithheldHint(effect: EffectCheck | undefined): void {
  if (!effect || (effect.checked && effect.state !== "staged")) return;
  if (effect.withheldReason !== undefined) {
    printRefusalHint({ withheld_reason: effect.withheldReason });
  }
}

/** This host's daemon. A guarded Enter whose request fails is unsent or unanswered (workspaces-5zkyt), never a failure of the send. */
function localPaneEffectTransport(client: DaemonClient): PaneEffectTransport {
  return {
    async capture(session, lines) {
      try {
        const cap = await client.post<Record<string, unknown>>("/api/transport/capture", { session, lines });
        return { readable: cap.status === 200, body: bodyOf(cap.data), detail: `capture HTTP ${String(cap.status)}` };
      } catch (err) {
        return { readable: false, body: {}, detail: (err as Error).message };
      }
    },
    async submitStaged(session, identity, waitForIdleMs) {
      let enter: { status: number; data: Record<string, unknown> };
      try {
        enter = await retryUnsentStall(() => client.post<Record<string, unknown>>("/api/transport/send", guardedEnterBody(session, identity), transportRequestOptions(waitForIdleMs)));
      } catch (err) {
        const failed = failedEnter(err);
        if (failed === undefined) throw err;
        return failed;
      }
      const body = bodyOf(enter.data);
      const hint = refusalHintLine(body);
      // 43k2.54 F1: an Enter the daemon accepted without confirming is unanswered (it may have pressed Enter), never accepted.
      if (hint === null && isUnconfirmedAcceptance(enter)) return { kind: "unanswered", detail: (body["error"] as string | undefined) ?? `HTTP ${String(enter.status)}` };
      if (hint !== null || isDaemonResponseError(enter)) {
        return {
          kind: "refused",
          detail: (body["error"] as string | undefined) ?? `HTTP ${String(enter.status)}`,
          ...(hint !== null ? refusalFieldsOf(body) : {}),
        };
      }
      return { kind: "accepted" };
    },
  };
}

/** An http host's daemon, through the same route `rig capture --host` and the send itself use. A capture with no
 *  answer is unreadable; an Enter whose request may have reached the remote is unanswered, never refused. */
function httpHostPaneEffectTransport(hostId: string, deps: RemoteHostDeps): PaneEffectTransport {
  return {
    async capture(session, lines) {
      const r = await runRemoteHttpOp(hostId, "POST", "/api/transport/capture", { session, lines }, deps, {});
      return { readable: r.ok, body: bodyOf(r.data), detail: r.ok ? `capture on ${hostId}: no pane in the answer` : `capture on ${hostId}: ${r.error ?? r.failedStep}` };
    },
    async submitStaged(session, identity, waitForIdleMs) {
      const r = await runRemoteHttpOp(hostId, "POST", "/api/transport/send", guardedEnterBody(session, identity), deps, { timeoutMs: transportSendBudgetMs(waitForIdleMs) });
      const body = bodyOf(r.data);
      const hint = refusalHintLine(body);
      const detail = (body["error"] as string | undefined) ?? r.error ?? r.failedStep;
      // 43k2.54 F1: an Enter the remote accepted without confirming is unanswered, as one whose request may have arrived.
      if (r.ok && hint === null && isUnconfirmedAcceptance({ status: r.status ?? 200, data: r.data })) return { kind: "unanswered", detail };
      if (r.ok && hint === null) return { kind: "accepted" };
      if (r.outcomeUnknown === true && hint === null) return { kind: "unanswered", detail };
      return {
        kind: "refused",
        detail,
        ...(hint !== null ? refusalFieldsOf(body) : {}),
      };
    },
  };
}

async function classifyDeliveryEffect(
  transport: PaneEffectTransport,
  session: string,
  identity: StagedIdentity,
  waitForIdleMs?: number,
  promptInteraction?: unknown,
  dangerouslyInteract = false,
): Promise<EffectCheck> {
  // A prompt answer can consume itself and advance to another menu. Never
  // let generic residual matching turn observational verification into a key.
  // Our intent also covers an older daemon that cannot report the disposition,
  // and a flagged send that the daemon treated as ordinary (no detected prompt).
  if (dangerouslyInteract || promptInteraction === "enter-sent" || promptInteraction === "unverified") {
    const disposition = promptInteraction === "enter-sent" || promptInteraction === "unverified"
      ? promptInteraction : "not reported by the daemon";
    return { checked: false, why: `explicit interaction (${disposition}); consumption unverified; no automatic submit retry` };
  }
  const probe = await detectStagedAtPrompt(transport, session, identity);
  if (probe.state === "unchecked") {
    return {
      checked: false,
      why: probe.why,
      ...(probe.whatToDo ? { whatToDo: probe.whatToDo } : {}),
      ...(probe.withheldReason ? { withheldReason: probe.withheldReason } : {}),
    };
  }
  if (probe.state === "not-staged") return { checked: true, state: "no-staged-residual" };
  const enter = await transport.submitStaged(session, identity, waitForIdleMs);
  if (enter.kind === "refused") {
    return {
      checked: true,
      state: "staged",
      remedy: "submit-refused",
      detail: enter.detail,
      ...(enter.whatToDo ? { whatToDo: enter.whatToDo } : {}),
      ...(enter.withheldReason ? { withheldReason: enter.withheldReason } : {}),
    };
  }
  if (enter.kind === "unanswered") return { checked: true, state: "staged", remedy: "submit-unanswered", detail: enter.detail };
  if (enter.kind === "unsent") return { checked: true, state: "staged", remedy: "submit-not-sent", detail: enter.detail };
  const recheck = await detectStagedAtPrompt(transport, session, identity);
  if (recheck.state === "staged") return { checked: true, state: "staged", remedy: "submitted-still-staged" };
  // workspaces-b36y: a recheck that could not read the pane (refused, or no readable pane) proves nothing about
  // whether the Enter consumed the text, so the delivery is unconfirmed, never cleared.
  if (recheck.state === "unchecked") {
    return {
      checked: true,
      state: "staged",
      remedy: "submitted-unconfirmed",
      detail: recheck.why,
      ...(recheck.whatToDo ? { whatToDo: recheck.whatToDo } : {}),
      ...(recheck.withheldReason ? { withheldReason: recheck.withheldReason } : {}),
    };
  }
  return { checked: true, state: "staged", remedy: "submitted-cleared" };
}

/** The re-read of one seat's pane that an effect line tells the operator to run: on an http host, that host's pane
 *  (`--host`), never this host's seat of the same name (workspaces-fr8q). */
function paneCaptureCommand(session: string, hostId?: string): string {
  return setOff(`rig capture ${shellWord(session)}${hostId === undefined ? "" : ` --host ${shellWord(hostId)}`}`);
}

/** 43k2.54 F1: the one wording of a send the daemon accepted without confirming it landed, in the unconfirmed-delivery form. */
function unconfirmedAcceptanceLine(data: Record<string, unknown>, session: string, hostId?: string): string {
  const reason = typeof data["reason"] === "string" ? data["reason"] : "outcome unknown";
  const error = typeof data["error"] === "string" ? `: ${data["error"]}` : "";
  return `Delivery UNCONFIRMED — the daemon accepted the send but cannot confirm it landed (${reason}${error}); `
    + `inspect ${paneCaptureCommand(session, hostId)} before any resend.`;
}

/** Renders an EffectCheck on the human surface — shared wording across the
 *  single-send and fan-out paths so the report is identical everywhere. `hostId` names the http host the send went to. */
function effectHumanLines(effect: EffectCheck, session: string, hostId?: string): string[] {
  if (!effect.checked) {
    const hints = effectHintLines(effect);
    if (hints.length > 0 || effect.stoppedAfterRefusal) {
      const reason = effect.stoppedAfterRefusal ? "pane verification not attempted after a prior refusal" : `pane capture refused (${effect.why})`;
      return [`Delivery UNCONFIRMED — ${reason}; inspect ${paneCaptureCommand(session, hostId)} before any resend.`, ...hints];
    }
    return [`Note: the pane-effect check could not run (${effect.why}); the verdict above is transport-level only.`];
  }
  if (effect.state === "no-staged-residual") return [];
  if (effect.remedy === "submitted-unconfirmed" || effect.remedy === "submit-unanswered") return unconfirmedLines(effect, `Submitted to ${session}, unconfirmed`, session, hostId);
  // workspaces-b36y review N7: a send left at the prompt says so in its first line, never "Sent to"; a cleared one keeps the
  // Delivery line its Remedy explains.
  const out = [effect.remedy === "submitted-cleared"
    ? "Delivery: staged, not consumed (checked: post-send pane capture; observed: the sent text is still at the prompt — typed, never submitted)"
    : `Typed to ${session}, still staged (not submitted)`];
  if (effect.remedy === "submitted-cleared") {
    out.push("Remedy: one guarded Enter submitted — the staged text left the prompt.");
  } else if (effect.remedy === "submitted-still-staged") {
    out.push(`Remedy: one guarded Enter submitted, but the text is STILL at the prompt — not consumed; stopping here (one submit is the contract). Inspect with ${paneCaptureCommand(session, hostId)}.`);
  } else if (effect.remedy === "submit-not-sent") {
    out.push(`Remedy: the text was delivered, but the one guarded Enter was not sent${effect.detail ? ` (${effect.detail})` : ""}. Do not resend: the text is already at the prompt. Inspect with ${paneCaptureCommand(session, hostId)}.`);
  } else {
    out.push(`Remedy: the single guarded Enter (submit path) was refused${effect.detail ? ` (${effect.detail})` : ""}; stopping here — one submit is the contract. Do not resend: the text is already at the prompt. Inspect with ${paneCaptureCommand(session, hostId)}.`);
    out.push(...effectHintLines(effect));
  }
  return out;
}

/**
 * The `--verify` lines after "Sent to", shared by the local and the http host send (workspaces-pna8). S3 (OPR.0.5.4.6):
 * "sent" must mean CONSUMED, never merely typed. A positive staged residual overrides the transport's answer; absence of a
 * residual proves nothing (a redrawn pane reads absent), so the transport's verdict stands unchanged in that case.
 */
function verifiedHumanLines(data: Record<string, unknown>, effect: EffectCheck, session: string, hostId?: string): string[] {
  // Only a cleared staged effect reaches here: an unresolved one returned before "Sent to" (b36y review N7).
  if (effect.checked && effect.state === "staged") return ["Verified: no", ...effectHumanLines(effect, session, hostId)];
  // Legacy line preserved verbatim (existing scripts grep `Verified:`); the Delivery line below carries the honest
  // three-outcome vocabulary (OPR.99.0.6.3): `Verified: no` alone collapsed a landed-but-redraw-raced send into the same
  // line as a miss.
  const out = [`Verified: ${data["verified"] ? "yes" : "no"}`];
  if (data["outcome"] === "delivered") {
    out.push("Delivery: delivered (message landed; render confirmed)");
  } else if (data["outcome"] === "rendered-unconfirmed") {
    out.push(`Delivery: rendered-unconfirmed (landed; pane re-render not confirmed; confirm with ${paneCaptureCommand(session, hostId)})`);
  }
  return [...out, ...effectHumanLines(effect, session, hostId)];
}

/** workspaces-b36y: the one wording of an unconfirmed guarded submit, shared by the single-send and fan-out lines: what happened
 *  (typed, one Enter sent), what is unknown (whether it left the prompt), and not to resend; then the refusal's hint, if it gave one. */
function unconfirmedLines(effect: Extract<EffectCheck, { state: "staged" }>, head: string, session: string, hostId?: string): string[] {
  const hints = effectHintLines(effect);
  const unknownBecause = effect.remedy === "submit-unanswered"
    ? `no answer came back for the Enter (${effect.detail ?? "no reason given"})`
    : `${hints.length === 0 ? "the recheck could not read the pane" : "the recheck capture was refused"} (${effect.detail ?? "no reason given"})`;
  return [`${head} — the text was typed and one guarded Enter sent, but ${unknownBecause}; `
    + `whether it left the prompt is UNKNOWN. Do not resend (one submit is the contract); inspect with ${paneCaptureCommand(session, hostId)}.`,
  ...hints];
}

/** The machine outcome for an unresolved staged effect: unknown after an unreadable recheck, otherwise not consumed. */
function unresolvedOutcome(effect: EffectCheck | undefined): "submit-unconfirmed" | "staged-not-consumed" | "capture-unconfirmed" | "capture-refused" {
  if (effect && !effect.checked) return hasEffectGuidance(effect) ? "capture-refused" : "capture-unconfirmed";
  return effect?.state === "staged" && (effect.remedy === "submitted-unconfirmed" || effect.remedy === "submit-unanswered")
    ? "submit-unconfirmed" : "staged-not-consumed";
}

/**
 * workspaces-5zkyt: the exit code of a send whose only trouble is these unresolved effects. Text seen at the prompt has its own code; an
 * effect the check could not read at all stays 1. A fan-out with both says 1.
 */
function unresolvedExitCode(unresolved: readonly EffectCheck[]): number {
  return unresolved.every((effect) => effect.checked) ? STAGED_NOT_SUBMITTED_EXIT : 1;
}

/** True when a staged detection did not end consumed — a non-silent failure. */
function effectUnresolved(effect: EffectCheck | undefined): boolean {
  return !!effect && (effect.checked ? effect.state === "staged" && effect.remedy !== "submitted-cleared" : hasEffectGuidance(effect) || !!effect.stoppedAfterRefusal);
}

/**
 * S3 (OPR.0.5.4.6) — the staged-at-prompt detector, walk's staged-evidence
 * primitive generalized to plain sends. POSITIVE evidence only: text rendered
 * in the input-box region (on or after the LAST prompt line — scrollback above
 * it never counts) or the TUI's pasted-text placeholder. It proves STAGED; it
 * can never prove consumed (a redrawn pane reads absent — capture absence is
 * not evidence), so callers treat a non-staged answer as "no override", not as
 * a consumption proof.
 */
async function detectStagedAtPrompt(
  transport: PaneEffectTransport,
  session: string,
  identity: StagedIdentity,
): Promise<{ state: "staged" | "not-staged" } | { state: "unchecked"; why: string; whatToDo?: string; withheldReason?: string }> {
  const cap = await transport.capture(session, 50);
  const pane = cap.body["content"] as string | undefined;
  // workspaces-b36y review F1: a body carrying refusal guidance is a refusal at any status, so it is read before the pane: a guided
  // 200 with a cleared-looking pane proves nothing. refusalHintLine is the shared shape test.
  const hint = refusalHintLine(cap.body);
  if (hint !== null || !cap.readable || typeof pane !== "string") {
    return {
      state: "unchecked",
      why: (cap.body["error"] as string | undefined) ?? cap.detail,
      // pna8 N1: refusalHintLine decides THAT the body is guided; JSON carries the raw refusal fields byte for byte.
      ...(hint !== null ? refusalFieldsOf(cap.body) : {}),
    };
  }
  // r2 F3: isolate the CURRENT input region FIRST — from the LAST prompt-marker
  // line to the end of the pane. Everything above it is history; a stale
  // pasted-text placeholder in scrollback is never staged evidence, and the
  // guarded submit must never fire on history.
  const lines = pane.split("\n");
  let lastPrompt = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line !== undefined && PROMPT_LINE_PATTERN.test(line)) { lastPrompt = i; break; }
  }
  if (lastPrompt === -1) return { state: "not-staged" };
  const inputRegionRaw = lines.slice(lastPrompt).join("\n").replace(PROMPT_LINE_PATTERN, "");
  // IDENTITY FIRST (round-2 F2, desk-binding): the literal-residual match uses
  // the daemon submit-precheck's own normalization (strip ALL whitespace,
  // contiguous containment) so a detector-positive is compatible with the
  // guarded submit's precheck by construction.
  const norm = (s: string): string => s.replace(/\s+/g, "");
  if (identity.payloadHead.length > 0 && norm(inputRegionRaw).includes(identity.payloadHead)) {
    return { state: "staged" };
  }
  // Placeholder attribution ONLY AFTER identity: a pasted-text placeholder in
  // the current input region is staged-as-THIS-send only when its line count
  // binds to the same bytes the submit guard would verify. An unrelated
  // placeholder (someone else's staged content) is UNVERIFIABLE — never
  // staged-as-this-send, and the guarded submit must never fire on it.
  const placeholder = /\[Pasted text #\d+ \+(\d+) lines\]/.exec(inputRegionRaw);
  if (placeholder) {
    const extra = Number(placeholder[1]);
    const binds = identity.expectedLines > 1 && Math.abs(extra - identity.expectedLines) <= 2;
    if (binds) return { state: "staged" };
    return {
      state: "unchecked",
      why: `a pasted-text placeholder is present in the input region (+${String(extra)} lines) but does not match this send (${String(identity.expectedLines)} line(s)) — unverifiable, not treated as this send; no submit issued`,
    };
  }
  return { state: "not-staged" };
}

async function runCrossHostSend(
  hostId: string,
  session: string,
  text: string,
  opts: { verify?: boolean; force?: boolean; waitForIdle?: string; raw?: boolean; dangerouslyInteract?: boolean; reason?: string; from?: string; id?: string; urgent?: boolean; json?: boolean },
  deps: SendDeps,
  waitForIdleMs?: number,
  hint?: string,
  selfHostId?: string,
  seatSender?: string,
): Promise<void> {
  const loader = deps.hostRegistryLoader ?? loadHostRegistry;
  const runner = deps.crossHostRun ?? runCrossHostCommand;

  const registry = loader();
  if (!registry.ok) {
    emitCrossHostError(hostId, "registry-load-failed", registry.error, opts.json);
    return;
  }
  const resolved = resolveHost(registry.registry, hostId);
  if (!resolved.ok) {
    emitCrossHostError(hostId, "unknown-host", hint ? `${resolved.error} (${hint})` : resolved.error, opts.json);
    return;
  }
  const host = resolved.host;

  // OPR.0.4.6.MH4 — the http transport branch: an http-registered host (the
  // founder's `pair` front door) takes the CLI-direct path to the remote
  // daemon's shipped /api/transport/send. The ssh path below stays
  // byte-verbatim for ssh hosts (transport is dictated by the host entry —
  // ssh XOR http, never a fallback).
  if (host.transport === "http") {
    await runHttpHostSend(host, session, text, opts, deps, waitForIdleMs, hint, selfHostId, seatSender);
    return;
  }

  // Reconstruct argv for the remote `rig send` invocation. Options come first and the positionals
  // follow a `--` end-of-options sentinel, so message text that starts with `-` (`---`, `- bullet`,
  // a bare `--raw`, `--context=x`) is delivered as text on the remote instead of being parsed by the
  // remote Commander as an option. Everything after `--` is positional, so no option may follow it.
  const argv: string[] = ["rig", "send"];
  if (opts.verify) argv.push("--verify");
  if (opts.force) argv.push("--force");
  if (opts.waitForIdle !== undefined) argv.push("--wait-for-idle", opts.waitForIdle);
  if (opts.raw) argv.push("--raw");
  if (opts.dangerouslyInteract) argv.push("--dangerously-interact");
  if (opts.reason !== undefined) argv.push("--reason", opts.reason);
  if (opts.id !== undefined) argv.push("--id", opts.id);
  // workspaces-45hp: the remote `rig send` is a single-seat local send on its host, so it takes the flag as its own. A remote CLI older than
  // the flag refuses it as an unknown option: loud, never a routine send in its place.
  if (opts.urgent) argv.push("--urgent");
  // Sender provenance: the ssh relay re-runs `rig send` on the remote, which
  // would otherwise resolve ITS OWN session and degrade the envelope sender
  // to "unknown". Carry the origin so the remote envelope names the originating
  // session. Plumbing, not a gate.
  // P21 I4 rail 2: the origin is THIS relay's authenticated context ($OPENRIG_SESSION_NAME),
  // never a caller-supplied --from string (deprecated + ignored). NOTE: the remote now derives
  // From:/actor from ITS X-OpenRig-Session header, so the proper cross-host re-stamp is to set the
  // remote env (OPENRIG_SESSION_NAME=originTriple) rather than the --from argv below — the argv is a
  // deprecated no-op on the shipped remote pending that runner env-plumbing (flagged to orch).
  const originSender = seatSender; // P18: origin seat env, or undefined → remote renders the unknown-sender marker.
  // 51-09 increment 3: carry the ORIGIN's full <member>@<rig>@<selfHostId> triple
  // so the remote envelope names the ORIGIN host, not the relay's. Append this
  // host's self-id only when the origin isn't already a triple (a --from already
  // carrying an origin triple is preserved verbatim — never re-stamped).
  const originTriple =
    originSender && selfHostId && originSender.split("@").length < 3
      ? `${originSender}@${selfHostId}`
      : originSender;
  if (originTriple) argv.push("--from", originTriple);
  if (opts.json || opts.urgent) argv.push("--json");
  argv.push("--", session, text);

  // A2 (P23): ADDITIVELY set OPENRIG_SESSION_NAME=<origin triple> on the remote command line so the
  // remote's rig derives the ORIGIN identity from its env (the shipped derivation path), not its own
  // seat. --from STAYS on argv above (a pre-I4 remote still reads origin from it; the argv removal is a
  // separate P23-D1-gated increment). Same triple for both, composed once above.
  // workspaces-o9o.34: a SHELL sender (no seat, so no origin triple) tells the far `rig send` its own host and label, so the far host does
  // not label it with its own operator name. Enveloped sends only; a raw send carries no From line.
  const shellOrigin = !originTriple && !opts.raw && !opts.dangerouslyInteract && selfHostId
    ? { hostId: selfHostId, label: resolveOperatorLabel() } : undefined;
  const result = await runner(host, argv, { ...(originTriple ? { originTriple } : {}), ...(shellOrigin ? { shellOrigin } : {}) });

  let relayData: Record<string, unknown> | undefined;
  if (opts.urgent && result.ok) {
    try {
      const ack: unknown = JSON.parse(result.stdout);
      if (typeof ack === "object" && ack !== null && !Array.isArray(ack)) relayData = ack as Record<string, unknown>;
    } catch {
      // Older remote CLIs may not provide a structured acknowledgement.
    }
  }
  const relayUrgencyConfirmed = typeof relayData?.["messageId"] === "string" &&
    Boolean(relayData["messageId"]) && (opts.id === undefined || relayData["messageId"] === opts.id) &&
    relayData["urgency"] === "urgent";
  const relayUrgencyUnconfirmed = opts.urgent === true && result.ok && !relayUrgencyConfirmed;
  // workspaces-5zkyt: the far `rig send` typed the text and left it staged or unconfirmed. Its code and its own words pass through whole:
  // the failure line below would call it a failed command and cut the report short.
  const remoteStaged = "remoteExitCode" in result && result.remoteExitCode === STAGED_NOT_SUBMITTED_EXIT;
  if (opts.json) {
    console.log(JSON.stringify({
      cross_host: { host: host.id, target: hostDisplayTarget(host) },
      result,
      ...(relayUrgencyUnconfirmed ? { urgency_warning: URGENCY_UNCONFIRMED } : {}),
    }));
    if (!result.ok) process.exitCode = remoteStaged ? STAGED_NOT_SUBMITTED_EXIT : 1;
    return;
  }

  console.log(`[via host=${host.id} (${hostDisplayTarget(host)})]`);
  if (result.ok) {
    if (relayUrgencyUnconfirmed) console.error(URGENCY_UNCONFIRMED);
    if (relayData) {
      const remoteId = typeof relayData["messageId"] === "string" ? relayData["messageId"] : "";
      const remoteWarning = typeof relayData["warning"] === "string" ? relayData["warning"] : "";
      if (relayData["outcome"] === "retained") {
        console.log(`${relayData["reason"] === "handed_to_pump" ? `Accepted for ${session} (${remoteId}).` : `Retained, not delivered to ${session}.`} ${remoteWarning}`);
      } else {
        console.log(`Sent to ${session}`);
        if (remoteWarning) console.log(`Advisory: ${remoteWarning}`);
        if (opts.verify) {
          console.log(`Verified: ${relayData["verified"] ? "yes" : "no"}`);
          if (relayData["outcome"] === "delivered") console.log("Delivery: delivered (message landed; render confirmed)");
          else if (relayData["outcome"] === "rendered-unconfirmed") console.log(`Delivery: rendered-unconfirmed (landed; pane re-render not confirmed; confirm with ${setOff(`rig capture ${shellWord(session)}`)})`);
          if (relayData["effectCheck"]) {
            for (const line of effectHumanLines(relayData["effectCheck"] as EffectCheck, session)) console.log(line);
          }
        }
      }
    } else if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    return;
  }
  if (remoteStaged) {
    process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    console.log(`The text reached ${session} on ${host.id}, but it was not confirmed submitted. Do not resend; inspect with ${paneCaptureCommand(session, host.id)}.`);
    process.exitCode = STAGED_NOT_SUBMITTED_EXIT;
    return;
  }
  emitCrossHostFailure(host.id, hostDisplayTarget(host), result, opts.json);
}

/**
 * S4h: posts a cross-host send to THIS host's daemon, which commits a row and carries it to the far daemon. `direct` means nothing is held here and
 * the caller runs today's path: the local daemon said `far_legacy` (with why, which the sender is told), or it is down or older than this CLI
 * (no reason: today's `rig send --host` never needed it). A request that may have reached the daemon is never followed by a direct send, which could
 * deliver the message twice: only a refused connection, or a daemon with no such route, proves nothing was held.
 */
async function sendThroughLocalDaemon(
  host: HttpHostEntry,
  session: string,
  text: string,
  opts: { id?: string; urgent?: boolean; json?: boolean },
  deps: SendDeps,
): Promise<{ kind: "done" } | { kind: "direct"; reason?: string; binding?: "far_unbound" }> {
  let res: { status: number; data: Record<string, unknown> | null | undefined };
  try {
    const localTarget = await resolveLocalDaemonTarget(deps);
    if (reportLocalHealthRefusal(localTarget, opts.json)) return { kind: "done" };
    const client = deps.clientFactory(localTarget.url);
    res = await retryUnsentStall(() => client.post<Record<string, unknown> | null | undefined>("/api/messages/send-far", {
      host: host.id, session, text, ...(opts.id !== undefined ? { deliveryId: opts.id } : {}), ...(opts.urgent ? { urgent: true } : {}),
    }, transportRequestOptions(undefined)));
  } catch (err) {
    if (err instanceof PeerUidUnverifiedError) throw err;
    if (err instanceof DaemonResponseError && err.status === 404) return { kind: "direct" };
    if (retryableUnsentStall(err)) {
      printTransportFailure(err, { json: opts.json, rechecks: captureRechecks({ session }) });
      process.exitCode = NOT_SENT_STALL_EXIT;
      return { kind: "done" };
    }
    if (err instanceof DaemonTimeoutError && err.provablyNotSent && err.writeOutcome !== "unknown") {
      const fact = `This host's daemon did not respond; the message for ${session} was not sent (${err.message}).`;
      if (opts.json) console.log(JSON.stringify({ cross_host: { host: host.id, target: hostDisplayTarget(host), transport: "http" }, error: { fact } }));
      else console.error(fact);
      process.exitCode = 1;
      return { kind: "done" };
    }
    if (err instanceof DaemonTimeoutError || err instanceof DaemonResponseError || (err instanceof DaemonConnectionError && (err.writeOutcome === "unknown" || err.causeCode !== "ECONNREFUSED"))) {
      const fact = `This host's daemon may hold the message for ${session}: its answer was lost (${err.message}).`;
      if (opts.json) console.log(JSON.stringify({ cross_host: { host: host.id, target: hostDisplayTarget(host), transport: "http" }, error: { fact } }));
      else console.error(fact);
      process.exitCode = 1;
      return { kind: "done" };
    }
    return { kind: "direct" };
  }
  if (reportGuidedRedirect(res, Boolean(opts.json))) return { kind: "done" };
  if (opts.json && printJsonRefusal(res.data, { cross_host: { host: host.id, target: hostDisplayTarget(host), transport: "http" } })) return { kind: "done" };
  if (!opts.json && !isDaemonResponseError(res) && refusalHintLine(res.data) !== null) {
    console.error(formatHumanRefusal(res.data, res.status));
    printRefusalHint(res.data);
    process.exitCode = 1;
    return { kind: "done" };
  }
  const data = res.data ?? {};
  const strField = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
  if (data["outcome"] === "far_legacy") return { kind: "direct", reason: strField(data["reason"], "the far daemon has no accept route"), ...(data["binding"] === "far_unbound" ? { binding: "far_unbound" as const } : {}) };
  if (res.status === 404 && data["outcome"] === undefined) return { kind: "direct" };
  if (opts.json) {
    console.log(JSON.stringify({ cross_host: { host: host.id, target: hostDisplayTarget(host), transport: "http" }, result: { ok: isDaemonResponseOk(res) && data["outcome"] !== "unverifiable", status: res.status, data }, ...(opts.urgent && isDaemonResponseOk(res) && data["urgency"] !== "urgent" ? { urgency_warning: URGENCY_UNCONFIRMED } : {}) }));
    if (isDaemonResponseError(res) || data["outcome"] === "unverifiable") process.exitCode = 1;
    return { kind: "done" };
  }
  if (isDaemonResponseError(res)) {
    console.error(strField(data["error"] ?? data["reason"], `Send failed (HTTP ${String(res.status)})`));
    printRefusalHint(data);
    process.exitCode = 1;
    return { kind: "done" };
  }
  console.log(`[via host=${host.id} (${hostDisplayTarget(host)})]`);
  if (opts.urgent && data["urgency"] !== "urgent") console.error(URGENCY_UNCONFIRMED);
  if (data["binding"] === "far_unbound") console.error("far_unbound: the remote daemon could not verify the destination node.");
  const id = strField(data["messageId"]);
  if (data["outcome"] === "unverifiable") {
    console.log(`Message ${id} to ${session} on ${host.id} may have arrived; delivery cannot be verified and will not be retried.`);
    process.exitCode = 1;
    return { kind: "done" };
  }
  console.log(data["outcome"] === "received"
    ? `Delivered to ${session} on ${host.id} (${id}): its gate recorded it.`
    : data["outcome"] === "held"
    ? `Held by ${host.id} (${id}): it carries the message until ${session}'s gate records it. Not yet delivered.`
    : `Accepted for ${session} (${id}): this host carries it to ${host.id}. Not yet delivered.`);
  return { kind: "done" };
}

/**
 * OPR.0.4.6.MH4 C1 — cross-host send over http, CLI-DIRECT to the remote
 * daemon's shipped POST /api/transport/send (zero daemon-side changes).
 * Wrap parity BY CONSTRUCTION: the body is built exactly as the LOCAL path
 * builds it (same wrapSendBody call, same fields), so the remote daemon
 * receives what its own local CLI would post. `actorSession` is the local
 * sender verbatim — honest provenance; unknown on the remote it degrades to
 * the shipped non-blocking advisory, never a refusal. `--verify` prints the
 * REMOTE route's verified/outcome verbatim (remote-authoritative, never
 * locally synthesized), then runs the pane-effect check on the remote seat
 * through the same route (workspaces-pna8), exactly as a local send does. Deadline: transportSendBudgetMs(), plus waitForIdleMs
 * when --wait-for-idle. A send that may have arrived reads as unconfirmed.
 *
 * Auth posture (workspaces-06u5, Jim 2026-12-03: "Trust the tailnet"):
 * runRemoteHttpOp sends no Authorization; the remote's peer-trust gate
 * admits this host by its tailnet address. A remote that refuses it (403)
 * surfaces as the structured permission-gate step (never a hang, never
 * silent).
 */
async function runHttpHostSend(
  host: HttpHostEntry,
  session: string,
  text: string,
  opts: { verify?: boolean; force?: boolean; waitForIdle?: string; raw?: boolean; dangerouslyInteract?: boolean; reason?: string; from?: string; id?: string; urgent?: boolean; json?: boolean },
  deps: SendDeps,
  waitForIdleMs?: number,
  hint?: string,
  selfHostId?: string,
  seatSender?: string,
): Promise<void> {
  // P21 I4: cross-host send — the origin is the LOCAL seat env (this daemon's authenticated context per
  // rail 2), never a caller --from string. The remote renders From: = env; --from is deprecated + ignored.
  const senderSession = seatSender; // P18: seat env identity, or undefined → delivers-and-labels (unknown marker, null actor).
  // ROOT INVARIANT: host identity is added HERE, at the cross-host forwarding boundary — the
  // origin triple is constructed once for the remote render; local sends never carry it.
  const originSender =
    senderSession && selfHostId && senderSession.split("@").length === 2
      ? `${senderSession}@${selfHostId}`
      : senderSession;
  const raw = Boolean(opts.raw) || Boolean(opts.dangerouslyInteract);
  const outboundText = raw ? text : wrapSendBody(originSender ?? resolveOperatorLabel(), session, text, stampMeta(opts.id));

  // S4h: a plain send goes through this host's daemon, whose pump owns the hop. `verify`, `force`, `wait-for-idle` and raw text ask for what only
  // today's path can do, and they keep it.
  const plain = !raw && !opts.verify && !opts.force && waitForIdleMs === undefined;
  const local: { kind: "done" } | { kind: "direct"; reason?: string; binding?: "far_unbound" } = plain
    ? await sendThroughLocalDaemon(host, session, outboundText, opts, deps)
    : { kind: "direct" };
  if (local.kind === "done") return;
  const atMostOnce = local.reason;
  const binding = local.binding;

  // workspaces-o9o.16: enveloped text states its origin as the far daemon's accept takes it (this host's own id, and the seat or `unknown`), so
  // the far end names this host and says whether a reply works from there. A far daemon that predates the field ignores it.
  const origin = !raw && selfHostId ? { host: selfHostId, sender: originSender?.split("@").length === 3 ? originSender : "unknown" } : undefined;
  const deliveryId = opts.id ?? randomUUID();
  const result = await runRemoteHttpOp(host.id, "POST", "/api/transport/send", {
    session, text: outboundText, deliveryId, verify: opts.verify, force: opts.force, waitForIdleMs,
    dangerouslyInteract: opts.dangerouslyInteract, reason: opts.reason, actorSession: senderSession ?? null, ...(origin ? { origin } : {}),
    ...(opts.urgent ? { urgent: true } : {}),
  }, deps, { timeoutMs: transportSendBudgetMs(waitForIdleMs) });

  // A send that may have reached the remote is unconfirmed, not unreachable: it may have been delivered, and a
  // resend without checking risks a duplicate.
  const unconfirmed = !result.ok && result.outcomeUnknown === true;
  // 43k2.54 F1: the remote accepted the send but cannot say whether it landed (HTTP 202, ok false): unconfirmed, never "Sent to".
  const acceptedUnconfirmed = result.ok && isUnconfirmedAcceptance({ status: result.status ?? 200, data: result.data });
  const ack = result.data as Record<string, unknown> | undefined;
  const urgencyUnconfirmed = opts.urgent === true && result.ok && (ack?.["urgency"] !== "urgent" || ack["messageId"] !== deliveryId);
  const shown = unconfirmed ? { ...result, failedStep: "remote-outcome-unknown" as const } : result;
  const unconfirmedGuidance = {
    consequence: "Delivery UNCONFIRMED — the remote daemon may have received and delivered the message.",
    action: `Check the target before any resend: ${setOff(`rig capture ${shellWord(session)} --host ${shellWord(host.id)}`)}. A resend without checking risks a duplicate.`,
  };
  const data = (result.data ?? {}) as Record<string, unknown>;

  // workspaces-pna8: the pane-effect check runs on the remote seat, on the local path's gate (a delivered --verify send,
  // not one the remote retained), BEFORE any output, so the human and JSON encoders render the same effect truth.
  let effect: EffectCheck | undefined;
  if (opts.verify && result.ok && !acceptedUnconfirmed && data["outcome"] !== "retained") {
    effect = await classifyDeliveryEffect(httpHostPaneEffectTransport(host.id, deps), session, stagedIdentityFor(text, outboundText), waitForIdleMs, data["promptInteraction"], opts.dangerouslyInteract);
  }
  // pna8 review F1 (verify-qa): with --verify, an effect the check could not establish (the capture unreadable, refused or
  // paneless, or an explicit interaction that is never checked) is one the remote cannot confirm, so on this path it is
  // unresolved too: no "Sent to", exit 1, JSON ok false. A guided refusal (the capture answer carries what_to_do) is not
  // one of these: it is the same capture-refused verdict as the local send, with its next step (ruling A, the g6os rebase).
  const effectUnconfirmed = effect !== undefined && !effect.checked && !hasEffectGuidance(effect);
  const unresolved = effectUnresolved(effect) || effectUnconfirmed;

  if (opts.json && printJsonRefusal(result.data)) return;
  if (acceptedUnconfirmed) {
    if (opts.json) {
      console.log(JSON.stringify({
        cross_host: { host: host.id, target: hostDisplayTarget(host), transport: "http" },
        result: { ...result, ok: false },
        error: { fact: typeof data["reason"] === "string" ? data["reason"] : "outcome unknown", ...unconfirmedGuidance },
        ...(binding ? { binding } : {}),
      }));
    } else {
      console.log(`[via host=${host.id} (${hostDisplayTarget(host)})]`);
      console.log(unconfirmedAcceptanceLine(data, session, host.id));
    }
    process.exitCode = 1;
    return;
  }
  if (opts.json) {
    console.log(JSON.stringify({
      cross_host: { host: host.id, target: hostDisplayTarget(host), transport: "http" },
      // ONE verdict (round-2 F1): an unresolved effect makes no success claim in any field the remote's answer carries.
      result: unresolved ? { ...shown, ok: false, data: { ...data, ok: false, verified: false, outcome: effectUnconfirmed ? "effect-unconfirmed" : unresolvedOutcome(effect) } } : shown,
      ...(urgencyUnconfirmed ? { urgency_warning: URGENCY_UNCONFIRMED } : {}),
      ...(unconfirmed ? { error: { fact: result.error, ...unconfirmedGuidance } } : {}),
      ...(effect ? { effectCheck: effect } : {}),
      ...(!result.ok && hint ? { hint } : {}),
      ...(atMostOnce ? { guarantee: "at_most_once", guaranteeReason: atMostOnce } : {}),
      ...(binding ? { binding } : {}),
    }));
    emitEffectWithheldHint(effect);
    if (!result.ok) process.exitCode = 1;
    else if (effect && unresolved) process.exitCode = unresolvedExitCode([effect]);
    return;
  }

  if (binding === "far_unbound") console.error("far_unbound: the remote daemon could not verify the destination node.");
  if (atMostOnce) console.log(`Advisory: sent at most once, not carried until it arrives: ${atMostOnce}.`);
  if (!result.ok) {
    emitRemoteHttpFailure(host.id, hostDisplayTarget(host), shown, false, hint);
    if (unconfirmed) {
      console.error(`  ${unconfirmedGuidance.consequence}`);
      console.error(`  ${unconfirmedGuidance.action}`);
    }
    return;
  }

  console.log(`[via host=${host.id} (${hostDisplayTarget(host)})]`);
  if (urgencyUnconfirmed) console.error(URGENCY_UNCONFIRMED);
  if (data["outcome"] === "retained") {
    const messageId = typeof data["messageId"] === "string" ? data["messageId"] : "";
    const warning = typeof data["warning"] === "string" ? data["warning"] : "";
    console.log(`${data["reason"] === "handed_to_pump" ? `Accepted for ${session} (${messageId}).` : `Retained for ${session}; not delivered.`} ${warning}`);
    return;
  }
  const advisory = data["warning"] as string | undefined;
  // workspaces-pna8, as the local send (b36y review F2 and N7): a send that did not end consumed is no success: its own
  // first line, never "Sent to".
  if (effect && !effect.checked && effectUnconfirmed) {
    console.log(`Delivered to ${session} by transport, effect unconfirmed — the check could not establish whether the text was submitted (${effect.why}); `
      + `whether it left the prompt is UNKNOWN. Do not resend; inspect with ${paneCaptureCommand(session, host.id)}.`);
    if (advisory) console.log(`Advisory: ${advisory}`);
    process.exitCode = 1;
    return;
  }
  if (effect && unresolved) {
    for (const line of effectHumanLines(effect, session, host.id)) console.log(line);
    if (advisory) console.log(`Advisory: ${advisory}`);
    process.exitCode = unresolvedExitCode([effect]);
    return;
  }
  console.log(`Sent to ${session}`);
  if (advisory) {
    console.log(`Advisory: ${advisory}`);
  }
  // The REMOTE route's verdict, verbatim, then the effect: the local render, so scripts grepping `Verified:` behave
  // identically across hosts.
  if (opts.verify && effect) {
    for (const line of verifiedHumanLines(data, effect, session, host.id)) console.log(line);
  }
}

// OPR.0.4.3.30 — fan-out send (`--to` / `--pod` / `--rig`). Reuses the DAEMON's broadcast
// machinery (resolve → per-seat send loop → per-recipient results) via /api/transport/broadcast.
// The message is sent BARE; the daemon wraps each recipient in its own From/To envelope
// (envelopeSender). Ruling 03c35295: the daemon now renders the SCALE on the To line —
// a `--to` multi-send shows the FULL recipient list (WHO got it), a `--rig`/`--pod` shows the
// broadcast scale — plus a Sent stamp, so a recipient tells DM from broadcast header-alone.
// --raw / --dangerously-interact send exact text with NO envelope (envelopeSender omitted).
// Each recipient is guarded INDEPENDENTLY server-side; one refusal never aborts the set.
async function runFanOutSend(params: {
  toList: string[] | undefined;
  pod: string | undefined;
  rig: string | undefined;
  message: string;
  // ba41fea2 — `from` was omitted here while the caller already forwarded it
  // at runtime, so an explicit --from was silently dropped on fan-out only
  // (single-seat + both cross-host paths always honored it).
  opts: { verify?: boolean; force?: boolean; raw?: boolean; dangerouslyInteract?: boolean; reason?: string; from?: string; id?: string; urgent?: boolean; json?: boolean };
  deps: SendDeps;
  /** P18: the seat identity resolved from the seat env, or `undefined` when unresolvable (env-less send
   *  DELIVERS with the `<unknown sender>` marker + null actorSession — no refusal). */
  seatSender: string | undefined;
}): Promise<void> {
  const { toList, pod, rig, message, opts, deps, seatSender } = params;

  // qitem-c113bd41 — same advisory-probe/transport-authoritative contract
  // as the single-seat path, including ff13bcdf's lazy probe (see
  // resolveLocalDaemonUrl).
  const localTarget = await resolveLocalDaemonTarget(deps);
  if (reportLocalHealthRefusal(localTarget, opts.json)) return;
  const client = deps.clientFactory(localTarget.url);
  // P21 I4: the fan-out From: (specimen-5's forged surface, rendered into every recipient's terminal) is
  // DERIVED daemon-side from the transport header — the body envelopeSender is now only the enveloped
  // MARKER (its presence, not its value). So the origin is the seat env, never --from (deprecated +
  // ignored). Env == the stamped X-OpenRig-Session, so the body actor matches the derived actor.
  const senderSession = seatSender; // P18: seat env identity, or undefined → delivers-and-labels (unknown marker, null actor).
  const raw = Boolean(opts.raw) || Boolean(opts.dangerouslyInteract);

  const body: Record<string, unknown> & { deliveryId?: string; urgent?: boolean; sessions?: string[]; pod?: string; rig?: string; envelopeSender?: string } = {
    text: message,
    verify: opts.verify,
    force: opts.force,
    dangerouslyInteract: opts.dangerouslyInteract,
    reason: opts.reason,
    actorSession: senderSession ?? null,
  };
  if (opts.id !== undefined) body.deliveryId = opts.id;
  // workspaces-45hp: one urgency for the whole fan-out, which the daemon gives every recipient's message.
  if (opts.urgent) body.urgent = true;
  if (toList) body.sessions = toList;
  else if (pod) body.pod = pod;
  else if (rig) body.rig = rig;
  // Per-recipient envelope daemon-side unless raw/danger. The marker's PRESENCE (not its value) signals
  // the enveloped fan-out so the daemon derives From: from the transport header; its VALUE is ignored
  // daemon-side (I4). P18: fall open to the `<unknown sender>` marker when the seat is unresolvable so the
  // marker is ALWAYS present — an env-less fan-out still carries the anti-storm scale header (no
  // session-less storm), delivered-and-labelled rather than refused.
  if (!raw) {
    body.envelopeSender = senderSession ?? SENDER_FALLBACK;
  }

  interface BroadcastResultRow {
    sessionName: string;
    ok: boolean;
    error?: string;
    outcome?: string;
    reason?: string;
    promptInteraction?: unknown;
  }
  interface BroadcastPayload extends Record<string, unknown> {
    results?: BroadcastResultRow[];
    sent?: number;
    total?: number;
    failed?: number;
    warning?: string;
    error?: string;
  }
  let res: { status: number; data: BroadcastPayload };
  try {
    res = await retryUnsentStall(() => client.post<BroadcastPayload>("/api/transport/broadcast", body, transportBroadcastOptions(toList?.length)));
  } catch (err) {
    if (err instanceof DaemonConnectionError) {
      // 1b45cf21 — same helper as single-seat, so the remediation is
      // byte-identical across both local paths by construction (including the
      // --json envelope, threaded identically).
      printTransportFailure(err, { json: opts.json, rechecks: captureRechecks({ to: toList, rig, pod }) });
      process.exitCode = retryableUnsentStall(err) ? NOT_SENT_STALL_EXIT : 1;
      return;
    }
    throw err;
  }

  // S3 wave-1 fix (r2 F2): per-recipient effect classification BEFORE output
  // encoding — a fan-out with --verify verifies each delivered recipient by
  // pane effect (the daemon wraps per recipient, so the guarded submit's
  // expected text is the bare payload, which the wrapped render contains).
  if (reportGuidedRedirect(res, Boolean(opts.json))) return;
  if (opts.json && printJsonRefusal(res.data)) return;
  if (!opts.json && !isDaemonResponseError(res) && refusalHintLine(res.data) !== null) {
    console.error(formatHumanRefusal(res.data, res.status));
    printRefusalHint(res.data);
    process.exitCode = 1;
    return;
  }

  let effects: { sessionName: string; effect: EffectCheck }[] | undefined;
  if (opts.verify && isDaemonResponseOk(res)) {
    effects = [];
    const okRecipients = ((res.data.results as { sessionName: string; ok: boolean; outcome?: string; promptInteraction?: unknown }[] | undefined) ?? []).filter((r) => r.ok && r.outcome !== "retained" && r.sessionName);
    let stoppedAfterRefusal = false;
    for (const r of okRecipients) {
      const effect: EffectCheck = stoppedAfterRefusal
        ? { checked: false, why: "a prior pane capture was refused", stoppedAfterRefusal: true }
        : await classifyDeliveryEffect(localPaneEffectTransport(client), r.sessionName, stagedIdentityFor(message, message), undefined, r.promptInteraction, opts.dangerouslyInteract);
      effects.push({ sessionName: r.sessionName, effect });
      if (hasEffectGuidance(effect)) stoppedAfterRefusal = true;
    }
  }
  const effectBySeat = new Map((effects ?? []).map((e) => [e.sessionName, e.effect]));
  const unresolvedEffects = (effects ?? []).map((e) => e.effect).filter((effect) => effectUnresolved(effect));
  const unresolvedCount = unresolvedEffects.length;

  if (opts.json) {
    // Round-2 F1: ONE verdict per recipient — a staged-unresolved recipient's
    // row is not a delivery claim in any encoding.
    const rawResults = (res.data.results as { sessionName: string; ok: boolean; outcome?: string }[] | undefined) ?? [];
    const encodedResults = rawResults.map((r) => {
      const effect = effectBySeat.get(r.sessionName);
      if (!effectUnresolved(effect)) return r;
      if (unresolvedOutcome(effect) === "capture-unconfirmed" || unresolvedOutcome(effect) === "capture-refused") {
        return { ...r, ok: false, verified: false, outcome: unresolvedOutcome(effect), error: unresolvedOutcome(effect) === "capture-refused" ? "pane capture refused; delivery is unconfirmed" : "pane verification not attempted after a prior refusal; delivery is unconfirmed" };
      }
      return unresolvedOutcome(effect) === "submit-unconfirmed"
        ? { ...r, ok: false, verified: false, outcome: "submit-unconfirmed", error: effect?.checked && effect.state === "staged" && effect.remedy === "submit-unanswered"
          ? "staged; no answer came back for the one guarded submit, so consumption is unconfirmed"
          : "staged; the one guarded submit fired, but the recheck could not read the pane, so consumption is unconfirmed" }
        : { ...r, ok: false, verified: false, outcome: "staged-not-consumed", error: "staged, not consumed (pane effect); the one guarded submit did not clear it" };
    });
    // Round-3 (r2 row 00fb3a68): the machine-readable AGGREGATE derives from
    // the classified encoded outcomes, never the raw transport counts — a
    // staged-unresolved recipient is not sent/delivered in any field.
    const encodedSent = encodedResults.filter((r) => r.ok && r.outcome !== "retained").length;
    console.log(JSON.stringify(effects
      ? { ...res.data, ok: isDaemonResponseOk(res) && encodedResults.every((r) => r.ok), results: encodedResults, sent: encodedSent, failed: encodedResults.filter(r => !r.ok).length, retained: encodedResults.filter(r => r.outcome === "retained").length, effectChecks: effects }
      : res.data));
    const withheldEffect = (effects ?? []).find((e) => (!e.effect.checked || e.effect.state === "staged") && e.effect.withheldReason !== undefined)?.effect;
    emitEffectWithheldHint(withheldEffect);
    if (unresolvedCount > 0) process.exitCode = unresolvedExitCode(unresolvedEffects);
    // A recipient that got nothing outranks a staged one: the exit then says 1, and the rows say which is which.
    if (isDaemonResponseError(res) || rawResults.some((r) => !r.ok)) process.exitCode = 1;
    return;
  }

  if (isDaemonResponseError(res)) {
    const error = res.data.error;
    console.error(error ?? `Send failed (HTTP ${String(res.status)})`);
    printRefusalHint(res.data);
    process.exitCode = isDaemonServerError(res) ? 2 : 1;
    return;
  }

  const data = res.data;
  const results = data.results ?? [];
  // Round-2 F1 (desk-binding): ONE verdict line per recipient. A
  // staged-unresolved recipient gets its staged verdict INSTEAD of "sent" —
  // the false delivery claim is suppressed entirely, not qualified.
  for (const r of results) {
    // A row the pump carries waits for a busy seat; only the typing guard's rows are "held" (workspaces-o9o.9).
    if (r.outcome === "retained" && r.reason === "handed_to_pump") { console.log(`${r.sessionName}: accepted, not yet received; list what waits for it with rig seat queued ${shellWord(r.sessionName)}`); continue; }
    if (r.outcome === "retained") { console.log(`${r.sessionName}: retained, not delivered; inspect with rig seat held-messages`); continue; }
    if (!r.ok) {
      console.log(`${r.sessionName}: FAILED — ${r.error ?? "unknown error"}`);
      continue;
    }
    const ec = effectBySeat.get(r.sessionName);
    if (ec && !ec.checked && effectUnresolved(ec)) {
      const [line, ...hints] = effectHumanLines(ec, r.sessionName);
      if (line !== undefined) console.log(`${r.sessionName}: ${line}`);
      for (const hint of hints) console.log(`  ${hint}`);
      continue;
    }
    if (ec && ec.checked && ec.state === "staged") {
      if (ec.remedy === "submitted-cleared") {
        console.log(`${r.sessionName}: sent — staged at the prompt, cleared by one guarded Enter (consumed)`);
      } else if (ec.remedy === "submitted-unconfirmed" || ec.remedy === "submit-unanswered") {
        const [line, ...hints] = unconfirmedLines(ec, `${r.sessionName}: submitted, unconfirmed`, r.sessionName);
        console.log(line);
        for (const hint of hints) console.log(`  ${hint}`);
      } else {
        const [firstLine, secondLine, ...restHints] = effectHumanLines(ec, r.sessionName);
        const detail = secondLine ?? firstLine ?? "staged at prompt";
        console.log(`${r.sessionName}: staged, not consumed — ${detail}`);
        for (const hint of restHints) console.log(`  ${hint}`);
      }
    } else if (ec && !ec.checked) {
      console.log(`${r.sessionName}: sent (effect UNCHECKED: ${ec.why} — transport verdict only)`);
    } else {
      console.log(`${r.sessionName}: sent`);
    }
  }
  // The delivered count never includes a staged-unresolved recipient.
  const deliveredCount = Math.max(0, (data.sent ?? 0) - unresolvedCount);
  const unconfirmedCount = (effects ?? []).filter((e) => effectUnresolved(e.effect) && unresolvedOutcome(e.effect) !== "staged-not-consumed").length;
  const notConsumedCount = unresolvedCount - unconfirmedCount;
  console.log(`${String(deliveredCount)}/${String(data.total ?? 0)} delivered${notConsumedCount > 0 ? `, ${String(notConsumedCount)} staged-not-consumed` : ""}${unconfirmedCount > 0 ? `, ${String(unconfirmedCount)} unconfirmed` : ""}`);
  // S2 (OPR.0.5.4.3): surface additive advisories (e.g. the unknown-sender
  // sign-it notice) — an env-less operator must see it, not "sent" lines alone.
  const fanoutAdvisory = data.warning;
  if (fanoutAdvisory) {
    console.log(`Advisory: ${fanoutAdvisory}`);
  }
  if (unresolvedCount > 0) process.exitCode = unresolvedExitCode(unresolvedEffects);
  if ((data.failed ?? 0) > 0 || results.some((r) => !r.ok)) {
    process.exitCode = 1;
  }
}

function parseWaitForIdleMs(value: string | undefined): number | undefined | null {
  if (value === undefined) return undefined;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.ceil(seconds * 1000);
}

/** hc-w45: how long a client of the transport routes waits is ONE rule, shared with the daemon's own bound
 *  (@openrig/daemon/transport-budget). The 5 s read default gave up on delivered sends. */
function transportRequestOptions(waitForIdleMs?: number): { timeoutMs: number } {
  return { timeoutMs: transportSendBudgetMs(waitForIdleMs) };
}

/** The same for `/api/transport/broadcast`: the daemon delivers to its recipients one after another. `recipients` is the
 *  count the caller knows (an explicit list); a rig, a pod or everyone is resolved by the daemon and budgeted as the shared maximum. */
export function transportBroadcastOptions(recipients?: number): { timeoutMs: number } {
  return { timeoutMs: transportFanoutBudgetMs(recipients) };
}

/** B8-2 test seam: the transport-failure renderer, exported for the honesty pins. */
export function printTransportFailureForTest(err: DaemonConnectionError, opts?: { json?: boolean | undefined; rechecks?: readonly string[] }): void {
  printTransportFailure(err, opts);
}
import { PeerUidUnverifiedError } from "../peer-uid-unverified.js";
