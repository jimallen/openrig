// OPR.0.3.4.1 — rig start: one-command recovery orchestrator.
// Sequences existing primitives: daemon-start -> kernel auto-boot observe ->
// candidate listing (restore-usable snapshots) -> picker/flags ->
// per-rig restore (slice-02 /api/up) + reconcile (slice-03). Re-codes nothing.

import { Command } from "commander";
import { guidedRedirectPolicy, redirectPolicyFetch } from "@openrig/daemon/credential-transport";
import { displayHostUrl } from "@openrig/daemon/host-url-display";
import {
  asPlainRecord,
  decodeRefusalPayload,
  formatHumanRefusal,
  isDaemonResponseError,
  isGuidedRedirect,
  printHumanHealthRefusal,
  printJsonRefusal,
  printRefusalHint,
  refusalHintLine,
  reportGuidedRedirect,
  stripRefusalHintPrefix,
} from "../daemon-refusal.js";
import { DaemonClient, DaemonConnectionError, DaemonTimeoutError } from "../client.js";
import {
  getDaemonStatus,
  getDaemonUrl,
  reportGuidedHealthRefusal,
  startDaemon,
  waitForKernelReady,
} from "../daemon-lifecycle.js";
import { DaemonStartupPendingError } from "../launchd-daemon-route.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { freshSeatLaunchCommand } from "../fresh-seat-advice.js";
import { launchAcceptedFreshSeats, printFreshSeatNotes, type FreshSeatOutcome } from "../fresh-seat-accept.js";
import { launchStatusIsRunning } from "@openrig/daemon/launch-status";
import { describeRestoreStartupSource, type RestoreStartupSourceReport } from "../restore-startup-source.js";
import { rigAdviceHandle, fetchAdviceRigs, type AdviceRig } from "../rig-handle.js";

const LONG_RUNNING_UP_TIMEOUT_MS = 120_000;
const KERNEL_WAIT_MS = 60_000;

interface RigSummary {
  id: string;
  name: string;
  nodeCount?: number;
  lifecycleState?: string;
  // Includes intentional stops for restore selection; absent on older daemons.
  restoreLifecycleState?: string;
}

interface PlanPreviewNode {
  logicalId: string;
  intendedAction: string;
  reason?: string;
  // OPR.0.4.3.20 FR-6 — per-seat token truth on the wire (rig start's picker
  // only aggregates intendedAction; `rig up --plan` renders these per seat).
  tokenState?: "present" | "missing" | "stale" | "unverified";
  provenance?: string | null;
  lastVerified?: string | null;
  freshRequired?: boolean;
  runtimePrompt?: string;
  /** The status restore reports when it stops this seat before launching it (absent on older daemons). */
  restoreStatus?: "failed" | "awaiting-decision";
  /** OF-163: restore would reattach this seat's adopted session, which rig down left running (absent on older daemons). */
  reattach?: { sessionId: string; sessionName: string };
}

interface PlanPreviewResponse {
  status: string;
  mode: string;
  rigId: string;
  rigName: string;
  snapshot: { id: string; kind: string; createdAt: string } | null;
  wouldCaptureCurrentState: boolean;
  nodes: PlanPreviewNode[];
  mutated: boolean;
  /** Apply mode would refuse the whole rig (a seat's saved row is damaged); absent on older daemons or when not refused. */
  restoreRefusal?: { reason: string; seats: string[] };
}

export interface StartCandidate {
  rigId: string;
  rigName: string;
  lifecycleState: string;
  nodeCount: number;
  lastActivity: string | null;
  preview: PlanPreviewResponse | null;
}

interface PreviewErrorEntry {
  rigId: string;
  rigName: string;
  code: string;
  message: string;
  what_to_do?: string;
}

interface PreviewRefusalRecord {
  rigId: string;
  rigName: string;
  payload: Record<string, unknown>;
}

type PreviewClassification =
  | { kind: "candidate"; preview: PlanPreviewResponse }
  | { kind: "not_a_candidate" }
  | { kind: "guided_refusal"; error: PreviewErrorEntry; refusal: PreviewRefusalRecord }
  | { kind: "preview_error"; error: PreviewErrorEntry };

function firstNonEmptyString(record: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (record === null) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

/**
 * workspaces-pkrl (Jim 2026-12-07): classify a single rig's candidate preview response.
 * Any response carrying a non-empty `what_to_do` (any HTTP status, including 200, 3xx, and 404)
 * is a guided refusal for that rig alone: never admitted as a candidate and never swallowed as 404.
 */
function classifyPreviewResponse(
  rig: { id: string; name: string },
  response: { status: number; data: unknown },
): PreviewClassification {
  const decoded = decodeRefusalPayload(response.data);
  const record = asPlainRecord(decoded);
  const hintLine = refusalHintLine(decoded);
  if (hintLine !== null) {
    const trimmedHint = stripRefusalHintPrefix(hintLine);
    const code = firstNonEmptyString(record, ["code"]) ?? `http_${String(response.status)}`;
    const errorText = firstNonEmptyString(record, ["error", "what_failed", "message"]) ?? "preview failed";
    const refusalPayload: Record<string, unknown> = {
      ...(record ?? {}),
      error: errorText,
      what_to_do: trimmedHint,
    };
    return {
      kind: "guided_refusal",
      error: { rigId: rig.id, rigName: rig.name, code, message: errorText, what_to_do: trimmedHint },
      refusal: { rigId: rig.id, rigName: rig.name, payload: refusalPayload },
    };
  }
  if (response.status === 200 && record !== null && isPlanPreviewResponse(record)) {
    return { kind: "candidate", preview: record };
  }
  if (response.status === 404) {
    return { kind: "not_a_candidate" };
  }
  const code = firstNonEmptyString(record, ["code"]) ?? `http_${String(response.status)}`;
  const errorText = firstNonEmptyString(record, ["error", "what_failed", "message"]) ?? "preview failed";
  return {
    kind: "preview_error",
    error: { rigId: rig.id, rigName: rig.name, code, message: errorText },
  };
}

/**
 * Emit `rig start --json` output. When any rig's candidate preview returned a guided refusal,
 * emit the shared ob79 JSON refusal document additively over the start outcome (preserving
 * `status`, `restoredRigs`, and `previewErrors`) and print every refusal hint to stderr.
 */
function emitStartJson(
  outcome: Record<string, unknown>,
  previewRefusals: readonly PreviewRefusalRecord[],
): void {
  const publicOutcome = typeof outcome["uiUrl"] === "string" ? { ...outcome, uiUrl: displayHostUrl(outcome["uiUrl"]) } : outcome;
  const first = previewRefusals[0];
  if (first !== undefined) {
    const merged: Record<string, unknown> = { ...first.payload, ...publicOutcome };
    if (printJsonRefusal(merged)) {
      for (const extra of previewRefusals.slice(1)) printRefusalHint(extra.payload);
      return;
    }
  }
  console.log(JSON.stringify(publicOutcome));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlanPreviewResponse(data: Record<string, unknown>): data is PlanPreviewResponse & Record<string, unknown> {
  if (data["status"] !== "plan") return false;
  if (typeof data["mode"] !== "string" || typeof data["rigId"] !== "string" || typeof data["rigName"] !== "string") return false;
  if (typeof data["wouldCaptureCurrentState"] !== "boolean" || typeof data["mutated"] !== "boolean") return false;
  if (!Array.isArray(data["nodes"])) return false;
  const snapshot = data["snapshot"];
  if (snapshot !== null) {
    if (
      !isRecord(snapshot)
      || typeof snapshot["id"] !== "string"
      || typeof snapshot["kind"] !== "string"
      || typeof snapshot["createdAt"] !== "string"
    ) {
      return false;
    }
  }
  return true;
}

/** Default interactive [y/N] prompt (same shape as up.ts, reused for the TTY path). */
async function defaultPromptYesNo(question: string): Promise<boolean> {
  const readline = await import("node:readline");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise<boolean>((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

/** Minimal spacebar multi-select picker for TTY (NET-NEW, lightweight). */
async function multiSelectPicker(items: { label: string; value: string; checked: boolean }[]): Promise<string[]> {
  const readline = await import("node:readline");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.close();

  return new Promise<string[]>((resolve) => {
    const state = items.map((item) => ({ ...item }));
    let cursor = 0;

    const render = () => {
      process.stdout.write("\x1b[?25l");
      for (const [i, item] of state.entries()) {
        const prefix = i === cursor ? ">" : " ";
        const check = item.checked ? "[x]" : "[ ]";
        process.stdout.write(`\r${prefix} ${check} ${item.label}\n`);
      }
      process.stdout.write(`\r  (space=toggle, enter=confirm, a=all, n=none)\n`);
      process.stdout.write(`\x1b[${String(state.length + 1)}A`);
    };

    render();

    if (!process.stdin.isTTY) {
      resolve(state.filter((s) => s.checked).map((s) => s.value));
      return;
    }

    process.stdin.setRawMode(true);
    process.stdin.resume();

    const cleanup = () => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.removeListener("data", onData);
      process.stdout.write(`\x1b[${String(state.length + 1)}B\r`);
      process.stdout.write("\x1b[?25h");
    };

    const onData = (buf: Buffer) => {
      const key = buf.toString();
      if (key === " ") {
        const current = state[cursor];
        if (current) {
          current.checked = !current.checked;
        }
        render();
      } else if (key === "\r" || key === "\n") {
        cleanup();
        resolve(state.filter((s) => s.checked).map((s) => s.value));
      } else if (key === "\x1b[A" || key === "k") {
        cursor = Math.max(0, cursor - 1);
        render();
      } else if (key === "\x1b[B" || key === "j") {
        cursor = Math.min(state.length - 1, cursor + 1);
        render();
      } else if (key === "a") {
        state.forEach((s) => { s.checked = true; });
        render();
      } else if (key === "n") {
        state.forEach((s) => { s.checked = false; });
        render();
      } else if (key === "\x03") {
        cleanup();
        process.exitCode = 130;
        resolve([]);
      }
    };
    process.stdin.on("data", onData);
  });
}

export interface StartDeps extends StatusDeps {
  promptYesNo?: ((question: string) => Promise<boolean>) | undefined;
  /** Test seam (mirrors upCommand's): inject the preflight exec so auto-start tests
   *  never run real system commands. */
  preflightExec?: (cmd: string) => Promise<string>;
  /** workspaces-ptem: the daemon-port probe (true = free); default is the real TCP connect. A test injects its own. */
  checkPort?: (host: string, port: number) => Promise<boolean>;
}

export function startCommand(depsOverride?: StartDeps): Command {
  const cmd = new Command("start")
    .description("Start the daemon, verify kernel, and restore rigs that were last running")
    .addHelpText("after", `
Examples:
  rig start                         Interactive: daemon + kernel + pick-and-restore
  rig start --last                  Headless: restore everything that was running
  rig start --all                   Headless: restore all rigs with restore-usable snapshots
  rig start --rigs prod-rig dev-rig Headless: restore only the named rigs
`);
  const getDepsF = (): StartDeps =>
    depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  cmd
    .option("--last", "Headless: restore all rigs that were last running (zero prompts)")
    .option("--all", "Headless: restore all rigs with restore-usable snapshots (zero prompts)")
    .option("--rigs <names...>", "Headless: restore only the named rigs (zero prompts)")
    .option("--json", "JSON output for agents")
    .action(async (opts: { last?: boolean; all?: boolean; rigs?: string[]; json?: boolean }) => {
      const deps = getDepsF();

      // ---- PHASE 1: ensure daemon is running ----
      let status = await getDaemonStatus(deps.lifecycleDeps);
      if (status.state !== "running") {
        if (!opts.json) console.log("Starting daemon...");
        try {
          const { ConfigStore } = await import("../config-store.js");
          const configStore = new ConfigStore();
          const resolvedConfig = configStore.resolve();
          const hostResolution = configStore.resolveWithSource("daemon.host");
          const { SystemPreflight } = await import("../system-preflight.js");
          const { execSync } = await import("node:child_process");
          const { OPENRIG_DIR, resolveBindIntent } = await import("../daemon-lifecycle.js");
          // S20 (r2 repair): the SHARED dedicated-intent seam — an env-sourced
          // daemon.host (ENV_MAP ← OPENRIG_HOST, the injected routing channel) never
          // creates bind intent through auto-start; flag-less auto-start honors only a
          // FILE-sourced daemon.host or OPENRIG_BIND_HOST.
          const hostForDaemon = resolveBindIntent({
            flagHost: undefined,
            envBindHost: process.env["OPENRIG_BIND_HOST"],
            configSource: hostResolution.source,
            configHost: resolvedConfig.daemon.host,
          }).host;
          const job = deps.lifecycleDeps.readLoadedSupervisorJob?.();
          const preflight = new SystemPreflight({
            exec: depsOverride?.preflightExec ?? ((cmd: string) =>
              Promise.resolve(execSync(cmd, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }))),
            ...(depsOverride?.checkPort ? { checkPort: depsOverride.checkPort } : {}),
            configStore,
            getDaemonStatus: () => getDaemonStatus(deps.lifecycleDeps),
            openrigHome: OPENRIG_DIR,
          });
          const preflightResult = await preflight.run(job ? { port: job.options.port, host: job.options.host, portExplicit: true } : undefined);
          if (!preflightResult.ready) {
            for (const check of preflightResult.checks.filter((c) => !c.ok)) {
              console.error(`  ${check.name}: ${check.error ?? "unknown error"}`);
              if (check.fix) console.error(`    Fix: ${check.fix}`);
            }
            process.exitCode = 1;
            return;
          }
          await startDaemon({
            requireSupervisor: Boolean(job),
            portExplicit: Boolean(job),
            port: resolvedConfig.daemon.port,
            host: hostForDaemon,
            db: resolvedConfig.db.path,
            transcriptsEnabled: resolvedConfig.transcripts.enabled,
            transcriptsPath: resolvedConfig.transcripts.path,
            workspaceRoot: resolvedConfig.workspace.root,
            contextRoot: resolvedConfig.context.root,
            skillsRoot: resolvedConfig.skills.root,
            topologyRoot: resolvedConfig.topology.root,
          }, deps.lifecycleDeps);
          status = await getDaemonStatus(deps.lifecycleDeps);
        } catch (err) {
          console.error(
            err instanceof DaemonStartupPendingError
              ? err.message
              : `Daemon start failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          process.exitCode = 2;
          return;
        }
      }

      if (reportGuidedHealthRefusal(status, opts.json)) return;
      if (!opts.json && printHumanHealthRefusal(status)) return;
      if (status.state !== "running" || status.healthy === false) {
        console.error("Daemon is not healthy. Check with: rig daemon status");
        process.exitCode = 1;
        return;
      }

      const baseUrl = getDaemonUrl(status);
      const client = deps.clientFactory(baseUrl);

      // ---- PHASE 2: kernel invariant — verify/await kernel readiness ----
      if (!opts.json) console.log("Waiting for kernel...");
      const kernelResult = await waitForKernelReady(baseUrl, KERNEL_WAIT_MS);
      if (!kernelResult.ok) {
        if (kernelResult.kernelState === "skipped") {
          // The daemon also skips its boot when a kernel rig already exists (kernel-boot.ts).
          // That rig need not be running, after a reboot it is not, and this command does not restore it.
          if (!opts.json) console.log(kernelResult.detail === "kernel rig already managed"
            ? "Kernel auto-boot skipped (kernel rig already managed). If its seats are not running, for example after a reboot, bring it back with: rig up kernel --existing"
            : "Kernel auto-boot skipped (--no-kernel or test mode), including the operator that helps you start a team. To start it later, run rig, set up or select kernel, then start its operator seat.");
        } else {
          if (opts.json && kernelResult.refusalBody !== undefined) {
            if (printJsonRefusal(kernelResult.refusalBody)) return;
            console.log(JSON.stringify(kernelResult.refusalBody));
            process.exitCode = 1;
            return;
          }
          const terminalFailure = ["auth_blocked", "spec_missing", "bootstrap_failed", "degraded"].includes(kernelResult.kernelState ?? "");
          console.error(`${terminalFailure ? "Kernel failed to start" : "Kernel did not report ready before the deadline"}: state=${kernelResult.kernelState ?? "unknown"}, detail=${kernelResult.detail ?? "none"}`);
          console.error("Cannot proceed to rig restore without a working kernel.");
          console.error("Fix: resolve the kernel issue, then rerun: rig start");
          printRefusalHint(kernelResult.refusalBody);
          process.exitCode = 1;
          return;
        }
      } else if (!opts.json) {
        console.log("Kernel ready.");
      }

      // Verify UI is actually serving before announcing the URL.
      let uiUrl: string | null = null;
      try {
        const healthRes = await redirectPolicyFetch(fetch, guidedRedirectPolicy)(`${baseUrl}/healthz`);
        const healthBodyText = await healthRes.text().catch(() => "");
        const healthPayload = decodeRefusalPayload(healthBodyText);
        if (reportGuidedRedirect({ status: healthRes.status, data: healthPayload }, Boolean(opts.json))) return;
        if (opts.json && printJsonRefusal(healthPayload)) return;
        if (refusalHintLine(healthPayload) !== null) {
          console.error(formatHumanRefusal(healthPayload, healthRes.status));
          printRefusalHint(healthPayload);
          process.exitCode = 1;
          return;
        }
        if (healthRes.ok) {
          uiUrl = baseUrl;
        }
      } catch { /* UI not serving yet — degrade gracefully */ }
      if (uiUrl && !opts.json) {
        console.log(`UI: ${displayHostUrl(uiUrl)}`);
      }

      // ---- PHASE 3: list last-running candidates ----
      let allSummaries: RigSummary[];
      try {
        const res = await client.get<RigSummary[] | null | undefined>("/api/rigs/summary");
        if (reportGuidedRedirect(res, Boolean(opts.json))) return;
        if (opts.json && printJsonRefusal(res.data)) return;
        if (refusalHintLine(res.data) !== null) {
          console.error(formatHumanRefusal(res.data, res.status));
          printRefusalHint(res.data);
          process.exitCode = 1;
          return;
        }
        if (res.status === 403) {
          if (opts.json) console.log(JSON.stringify(res.data));
          else {
            console.error("Failed to list rigs: daemon refused the request (HTTP 403).");
            printRefusalHint(res.data);
          }
          process.exitCode = 1;
          return;
        }
        if (res.status !== 200) throw new Error(`Daemon returned HTTP ${String(res.status)}`);
        allSummaries = res.data ?? [];
      } catch (err) {
        console.error(`Failed to list rigs: ${err instanceof Error ? err.message : String(err)}. Daemon may not be ready.`);
        process.exitCode = 1;
        return;
      }

      // Guard BLOCKING f359e3a3: use the id-based Explorer route for candidate
      // preview (POST /api/rigs/:id/up with plan:true) instead of the name-based
      // POST /api/up which 409s on same-name rigs and silently drops them.
      const candidates: StartCandidate[] = [];
      // Guard BLOCKING bfed4ce3: track preview errors so they are not collapsed
      // into a clean empty-candidate result.
      // workspaces-pkrl (Jim 2026-12-07): a guided refusal on one rig's preview
      // skips only that rig, records its error + what_to_do (and refusal payload
      // for the ob79 --json document), restores the remaining rigs, and exits 1.
      const previewErrors: PreviewErrorEntry[] = [];
      const previewRefusals: PreviewRefusalRecord[] = [];
      for (const rig of allSummaries) {
        if (rig.name === "kernel") continue;
        const lifecycleState = rig.restoreLifecycleState ?? rig.lifecycleState;
        if (lifecycleState === "running") continue;

        try {
          const planRes = await client.post<Record<string, unknown>>(
            `/api/rigs/${encodeURIComponent(rig.id)}/up`,
            { plan: true },
          );
          const classified = classifyPreviewResponse(rig, planRes);
          if (classified.kind === "candidate") {
            let lastActivity: string | null = null;
            try {
              const rigDetail = await client.get<{ sessions?: { lastSeenAt?: string | null }[] } | null | undefined>(`/api/rigs/${rig.id}`);
              const sessions = rigDetail.data?.sessions ?? [];
              const dates = sessions.map((s) => s.lastSeenAt).filter((d): d is string => !!d).sort();
              lastActivity = dates.at(-1) ?? null;
            } catch { /* degrade: lastActivity stays null */ }

            candidates.push({
              rigId: rig.id,
              rigName: rig.name,
              lifecycleState: lifecycleState ?? "unknown",
              nodeCount: rig.nodeCount ?? 0,
              lastActivity,
              preview: classified.preview,
            });
          } else if (classified.kind === "not_a_candidate") {
            // Unguided 404 (no_snapshot or not found) — this rig is not a candidate (expected exclusion).
          } else if (classified.kind === "guided_refusal") {
            previewErrors.push(classified.error);
            previewRefusals.push(classified.refusal);
            if (!opts.json) {
              console.error(`  ${rig.name}: candidate preview failed -- ${classified.error.message} (${classified.error.code})`);
              printRefusalHint(classified.refusal.payload);
            }
          } else {
            previewErrors.push(classified.error);
            if (!opts.json) {
              console.error(`  ${rig.name}: candidate preview failed -- ${classified.error.message} (${classified.error.code})`);
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          previewErrors.push({ rigId: rig.id, rigName: rig.name, code: "transport_error", message: msg });
          if (!opts.json) console.error(`  ${rig.name}: candidate preview unavailable (transport error)`);
        }
      }

      if (candidates.length === 0) {
        if (opts.json) {
          emitStartJson({
            status: previewErrors.length > 0 ? "started_with_errors" : "started",
            candidates: [],
            restoredRigs: [],
            previewErrors: previewErrors.length > 0 ? previewErrors : undefined,
          }, previewRefusals);
        } else {
          if (previewErrors.length > 0) {
            console.error(`${String(previewErrors.length)} rig(s) failed preview (see errors above). Some candidates may be missing.`);
          } else {
            console.log("Daemon and kernel are up. No rigs to restore.");
          }
        }
        if (previewErrors.length > 0) process.exitCode = 1;
        return;
      }

      // ---- PHASE 4: selection (id-grounded, rev1 BLOCKING b4c6ada4) ----
      let selectedCandidates: StartCandidate[];
      if (opts.all || opts.last) {
        selectedCandidates = [...candidates];
      } else if (opts.rigs) {
        const requestedRigs = opts.rigs;
        selectedCandidates = candidates.filter((c) => requestedRigs.includes(c.rigName));
        const missing = requestedRigs.filter((n) => !candidates.some((c) => c.rigName === n));
        if (missing.length > 0) {
          if (opts.json && previewRefusals.length > 0) {
            const matchingRefusals = previewRefusals.filter((r) => missing.includes(r.rigName));
            emitStartJson({
              status: previewErrors.length > 0 ? "started_with_errors" : "started",
              candidates: candidates.map((c) => ({ rigName: c.rigName, lifecycleState: c.lifecycleState })),
              restoredRigs: [],
              previewErrors: previewErrors.length > 0 ? previewErrors : undefined,
            }, matchingRefusals.length > 0 ? matchingRefusals : previewRefusals);
          } else {
            console.error(`Rig(s) not found in candidate set: ${missing.join(", ")}`);
            console.error(`Available candidates: ${candidates.map((c) => c.rigName).join(", ")}`);
          }
          process.exitCode = 1;
          return;
        }
      } else {
        // TTY interactive: offer fast default + picker
        const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
        if (!interactive) {
          console.error("No TTY available. Use --last, --all, or --rigs <names> for headless mode.");
          if (opts.json) {
            emitStartJson({
              status: previewErrors.length > 0 ? "started_with_errors" : "started",
              candidates: candidates.map((c) => ({ rigName: c.rigName, lifecycleState: c.lifecycleState })),
              restoredRigs: [],
              previewErrors: previewErrors.length > 0 ? previewErrors : undefined,
            }, previewRefusals);
          }
          process.exitCode = 1;
          return;
        }

        console.log(`\n${String(candidates.length)} rig(s) were last running:\n`);
        for (const c of candidates) {
          const readiness = summarizeReadiness(c);
          const activity = c.lastActivity ? `last active ${c.lastActivity}` : "";
          console.log(`  ${c.rigName}  (${String(c.nodeCount)} seats, ${c.lifecycleState}${activity ? ", " + activity : ""})  ${readiness}`);
        }
        console.log("");

        const ask = depsOverride?.promptYesNo ?? defaultPromptYesNo;
        const restoreAll = await ask(`Restore all ${String(candidates.length)} rig(s)? [Y/pick] `);

        if (restoreAll) {
          selectedCandidates = [...candidates];
        } else {
          const pickedIds = await multiSelectPicker(
            candidates.map((c) => ({
              label: `${c.rigName}  (${String(c.nodeCount)} seats, ${c.lifecycleState})  ${summarizeReadiness(c)}`,
              value: c.rigId,
              checked: !c.preview?.restoreRefusal,
            })),
          );
          selectedCandidates = candidates.filter((c) => pickedIds.includes(c.rigId));
        }
      }

      if (selectedCandidates.length === 0) {
        if (opts.json && previewRefusals.length > 0) {
          emitStartJson({
            status: previewErrors.length > 0 ? "started_with_errors" : "started",
            uiUrl,
            candidates: candidates.map((c) => ({ rigName: c.rigName, lifecycleState: c.lifecycleState })),
            restoredRigs: [],
            previewErrors: previewErrors.length > 0 ? previewErrors : undefined,
          }, previewRefusals);
        } else if (!opts.json) {
          console.log("No rigs selected for restore.");
        }
        if (previewErrors.length > 0) process.exitCode = 1;
        return;
      }

      // ---- PHASE 5: restore each selected rig via id-based route (compose slice-02 path) ----
      if (!opts.json) console.log(`\nRestoring ${String(selectedCandidates.length)} rig(s)...\n`);

      const results: { rigName: string; status: string; nodes: { logicalId: string; status: string; error?: string }[]; what_to_do?: string; freshSeatOutcomes?: FreshSeatOutcome[] }[] = [];
      let forbiddenRestore = false;

      for (const candidate of selectedCandidates) {
        const rigName = candidate.rigName;
        const rigId = candidate.rigId;
        // OF-135/OF-152: how advice and an accepted fresh launch name this rig; every rig, archived included, read when needed.
        let adviceRigs: Promise<AdviceRig[] | null> | null = null;
        const rigHandle = async () => rigAdviceHandle(rigId, rigName, await (adviceRigs ??= fetchAdviceRigs(client)));

        // Check if the rig is already running (idempotent rerun: reconcile, don't relaunch).
        let rerunRefused = false;
        try {
          const freshSummary = await client.get<RigSummary[]>("/api/rigs/summary");
          if (isGuidedRedirect(freshSummary) || refusalHintLine(freshSummary.data) !== null) {
            const payload = asPlainRecord(decodeRefusalPayload(freshSummary.data));
            if (payload !== null) {
              previewRefusals.push({ rigId, rigName, payload });
            }
            const errorText = firstNonEmptyString(payload, ["error", "what_failed", "message"]) ?? `HTTP ${String(freshSummary.status)}`;
            const hint = firstNonEmptyString(payload, ["what_to_do"]);
            if (!opts.json) {
              console.error(formatHumanRefusal(freshSummary.data, freshSummary.status));
              printRefusalHint(freshSummary.data);
            }
            results.push({ rigName, status: "error", nodes: [], ...(hint ? { what_to_do: hint } : {}) });
            forbiddenRestore = true;
            rerunRefused = true;
            if (!opts.json && !hint) console.error(`  ${rigName}: ${errorText}`);
          } else {
            const current = (Array.isArray(freshSummary.data) ? freshSummary.data : []).find((r) => r.id === rigId);
            if ((current?.restoreLifecycleState ?? current?.lifecycleState) === "running") {
              if (!opts.json) console.log(`  ${rigName}: already running (skipping)`);
              results.push({ rigName, status: "already_running", nodes: [] });
              continue;
            }
          }
        } catch { /* proceed with restore attempt */ }
        if (rerunRefused) continue;

        try {
          // Rev1 BLOCKING b4c6ada4: use id-based route for restore too (not
          // name-based /api/up which 409s on same-name rigs).
          const res = await client.post<Record<string, unknown>>(
            `/api/rigs/${encodeURIComponent(rigId)}/up`,
            { plan: false },
            { timeoutMs: LONG_RUNNING_UP_TIMEOUT_MS },
          );

          if (reportGuidedRedirect(res, Boolean(opts.json))) return;
          const guidedRestoreHint = refusalHintLine(res.data);
          // Guard BLOCKING 25661f72: check HTTP status and guided refusal before treating the
          // response as a success. The daemon returns non-2xx JSON payloads (rig_not_stopped,
          // pre_restore_validation_failed, ambiguous_name) or guided 2xx refusals without throwing.
          if (isDaemonResponseError(res) || guidedRestoreHint !== null) {
            if (res.status === 403 || guidedRestoreHint !== null) forbiddenRestore = true;
            const payload = asPlainRecord(decodeRefusalPayload(res.data));
            if (guidedRestoreHint !== null && payload !== null) {
              previewRefusals.push({ rigId, rigName, payload });
            }
            const code = res.data["code"] as string | undefined;
            const errorText = typeof res.data["error"] === "string" ? res.data["error"] : "restore failed";
            if (!opts.json) {
              if (code === "pre_restore_validation_failed") {
                console.error(`  ${rigName}: restore blocked (pre-validation failed)`);
                const blockers = (res.data["blockers"] as { message: string; remediation: string }[] | undefined) ?? [];
                for (const b of blockers) {
                  console.error(`    ${b.message}`);
                  console.error(`      fix: ${b.remediation}`);
                }
              } else {
                console.error(`  ${rigName}: ${errorText} (${code ?? `HTTP ${String(res.status)}`})`);
              }
              printRefusalHint(res.data);
            }
            const hint = res.data["what_to_do"];
            results.push({ rigName, status: code ?? "error", nodes: [], ...(typeof hint === "string" ? { what_to_do: hint } : {}) });
            continue;
          }

          const resStatus = res.data["status"] as string;
          const nodes = (res.data["nodes"] as { logicalId: string; status: string; error?: string; startupSource?: RestoreStartupSourceReport; reattached?: { sessionName: string } }[] | undefined) ?? [];
          const rigResult = res.data["rigResult"] as string | undefined;

          if (!opts.json) {
            console.log(`  ${rigName}: ${rigResult ?? resStatus}`);
            for (const n of nodes) {
              if (n.status === "awaiting-decision" && n.error) {
                console.log(`    ${n.logicalId}: awaiting-decision -- ${n.error}`);
              } else if (n.reattached) {
                console.log(`    ${n.logicalId}: reattached -- adopted session ${n.reattached.sessionName}, which rig down left running`); // OF-163
              } else {
                console.log(`    ${n.logicalId}: ${n.status}`);
              }
              // OF-32 stage 3: a seat this restore started fresh says where its startup files came from.
              if (n.startupSource) console.log(`      ${describeRestoreStartupSource(n.startupSource)}`);
            }
          }

          // Handle the awaiting-decision ASK (compose the slice-02 TTY flow).
          let freshSeatOutcomes: FreshSeatOutcome[] | undefined;
          const awaiting = nodes.filter((n) => n.status === "awaiting-decision");
          if (awaiting.length > 0) {
            const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) || Boolean(depsOverride?.promptYesNo);
            if (interactive) {
              const ask = depsOverride?.promptYesNo ?? defaultPromptYesNo;
              const accepted: string[] = [];
              for (const n of awaiting) {
                const reason = n.error ?? "original session unresumable";
                const yes = await ask(`    Couldn't resume ${n.logicalId} (reason: ${reason}). Fresh-prime? [y/N] `);
                if (yes) accepted.push(n.logicalId);
              }
              if (accepted.length > 0) {
                // OF-135 (review-x2 F1): the same rig handle the printed advice uses (its id when the name is shared).
                const outcomes = await launchAcceptedFreshSeats(client, accepted, await rigHandle(), "operator accepted fresh start at rig start", LONG_RUNNING_UP_TIMEOUT_MS);
                if (outcomes.some((o) => o.refusalBody !== undefined)) freshSeatOutcomes = outcomes;
                for (const o of outcomes) {
                  if (o.ok) {
                    if (!opts.json) console.log(`    ${o.logicalId}: fresh-primed`);
                  } else {
                    console.error(`    ${o.logicalId}: fresh start failed for ${rigName}${o.httpStatus ? ` (HTTP ${String(o.httpStatus)})` : ""}: ${o.message ?? "unknown error"}`);
                  }
                  printFreshSeatNotes(o, "    ");
                }
              } else if (!opts.json) {
                console.log(`    No fresh sessions started for ${rigName}.`);
              }
            } else {
              // Headless: report honestly, no auto-substitute.
              const handle = await rigHandle();
              for (const n of awaiting) {
                if (!opts.json) console.error(`    ${n.logicalId}: awaiting-decision -- to start only this seat fresh, run: ${freshSeatLaunchCommand(n.logicalId, handle)}`);
              }
            }
          }

          results.push({ rigName, status: rigResult ?? resStatus, nodes, ...(freshSeatOutcomes ? { freshSeatOutcomes } : {}) });
        } catch (err) {
          if (err instanceof DaemonTimeoutError) {
            if (err.provablyNotSent) {
              console.error(`  ${rigName}: ${err.message}; request not sent — the daemon is stalled or overloaded. Retry once the daemon recovers.`);
            } else {
              console.error(`  ${rigName}: timed out; the daemon may still be processing. Verify with: rig ps`);
            }
            results.push({ rigName, status: "timeout", nodes: [] });
          } else if (err instanceof DaemonConnectionError) {
            const outcome = err.provablyNotSent ? "request not sent" : "the daemon may still be processing. Verify with: rig ps";
            console.error(`  ${rigName}: ${err.message}; ${outcome}`);
            results.push({ rigName, status: "error", nodes: [] });
          } else {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`  ${rigName}: ${msg}`);
            results.push({ rigName, status: "error", nodes: [] });
          }
        }
      }

      if (opts.json) {
        emitStartJson({
          status: previewErrors.length > 0 ? "started_with_errors" : "started",
          uiUrl,
          candidates: candidates.map((c) => ({ rigName: c.rigName, lifecycleState: c.lifecycleState })),
          restoredRigs: results,
          previewErrors: previewErrors.length > 0 ? previewErrors : undefined,
        }, previewRefusals);
      }

      // Exit code: 1 if any rig has non-clean outcome. Include HTTP error codes
      // and non-clean rigResult values (partially_restored, failed, not_attempted).
      const NON_CLEAN_STATUSES = new Set(["timeout", "error", "skipped", "partially_restored", "failed", "not_attempted", "rig_not_stopped", "saved_row_damaged", "ambiguous_name", "pre_restore_validation_failed"]);
      const hasFailure = forbiddenRestore || previewErrors.length > 0 || results.some((r) =>
        NON_CLEAN_STATUSES.has(r.status) ||
        r.nodes.some((n) => !launchStatusIsRunning(n.status)),
      );
      if (hasFailure) process.exitCode = 1;
    });

  return cmd;
}

export function summarizeReadiness(c: StartCandidate): string {
  if (!c.preview) return "";
  // The whole restore is refused (OF-62): no seat is ready, whatever each seat's own forecast says.
  if (c.preview.restoreRefusal) return "[restore refused]";
  // A seat restore reports failed (removed since the snapshot) has nothing to ask: the rest is still ready to resume.
  const restored = c.preview.nodes.filter((n) => n.restoreStatus !== "failed");
  const actions = restored.map((n) => n.intendedAction);
  if (actions.length === 0) return "[mixed]";
  // z6 review F4: a rig whose every seat is reattached starts nothing and resumes nothing.
  if (restored.every((n) => n.reattach)) return "[ready to reattach]";
  if (actions.every((a) => a === "resume-original")) return "[ready to resume]";
  if (actions.some((a) => a === "awaiting-decision")) return "[will ask before fresh]";
  if (actions.every((a) => a === "fresh-primed")) return "[fresh start]";
  return "[mixed]";
}
