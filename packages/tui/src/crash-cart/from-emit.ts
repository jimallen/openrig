// Crash-cart C3 unit-C — map the parsed `rig crash-cart --json` verdict onto the renderScreen
// daemon-down opts. Refusals and unavailable prerequisites stay visible, without
// turning a failed discovery into permission to restore or mint an identity.
import type { DaemonState, DaemonUnverifiedEvidence } from "./contract.js";
import { buildCrashCartModel, type CrashCartDiscoveryInput, type CrashCartModel } from "./crash-cart-model.js";
import { formatRefusalMessage, refusalDocumentOf, type DaemonRefusal } from "../refusal.js";
import type { RestoreLifecycleVM } from "./restore-lifecycle.js";

/** The `rig crash-cart --json` payload (mirrors the daemon verb's emit — the documented JSON contract). */
export interface CrashCartEmit {
  state: DaemonState;
  evidence?: DaemonUnverifiedEvidence;
  discovery?: CrashCartDiscoveryInput;
  refusal?: string;
}

/** The daemon-down subset of RenderOptions the TUI feeds renderScreen (empty ⇒ normal fleet views). */
export interface CrashCartRenderOpts {
  refusal?: DaemonRefusal;
  recoveryRefused?: boolean;
  unavailable?: string;
  unavailableExpanded?: boolean;
  starting?: string;
  daemonState?: DaemonState;
  crashCart?: CrashCartModel;
  daemonEvidence?: DaemonUnverifiedEvidence;
  /** B1 ROUND 2 — the live fleet-restore lifecycle surface (progress while running, rollup + triage
   *  when done). Set by main.ts as the operator-owned lifecycle polls; takes precedence over the
   *  cockpit while present, so the operator sees progress and the triage list rather than a bare refresh. */
  restore?: RestoreLifecycleVM | undefined;
  /** B1 ROUND 10 — the ⏎ confirm banner (non-zero-generation restore). Rendered IN the cockpit where the
   *  operator looks; ViewState.notice is NOT rendered in the daemon-down cockpit, so the confirm was
   *  invisible (first ⏎ appeared to do nothing). Present ⇔ pendingRestoreConfirm. */
  confirm?: string | undefined;
}

function guidanceStatusOf(value: unknown): number | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value) || !("evidence" in value)) return undefined;
  const evidence = value.evidence;
  if (evidence === null || typeof evidence !== "object" || Array.isArray(evidence) || !("guidance" in evidence)) return undefined;
  const guidance = evidence.guidance;
  if (guidance === null || typeof guidance !== "object" || Array.isArray(guidance) || !("status" in guidance)) return undefined;
  return typeof guidance.status === "number" ? guidance.status : undefined;
}

function errorDetailOf(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value) || !("error" in value)) return undefined;
  const err = value.error;
  if (typeof err === "string") return err;
  if (err !== null && typeof err === "object" && !Array.isArray(err) && "message" in err && typeof err.message === "string") {
    return err.message;
  }
  return undefined;
}

function isCrashCartEmit(value: unknown): value is CrashCartEmit {
  if (value === null || typeof value !== "object" || Array.isArray(value) || !("state" in value)) return false;
  return value.state === "up" || value.state === "down" || value.state === "unverified";
}

/** A refusal is an unavailable read, never an empty instance. */
export function crashCartRenderOpts(emit: CrashCartEmit): CrashCartRenderOpts {
  const topRefusal = refusalDocumentOf(emit, { method: "GET", route: "/healthz", status: emit.evidence?.guidance?.status });
  if (topRefusal) return { refusal: topRefusal };
  if (emit.evidence?.guidance) {
    const { status, error, whatToDo } = emit.evidence.guidance;
    return { refusal: { method: "GET", route: "/healthz", status, error, whatToDo } };
  }
  if (emit.refusal) return { unavailable: emit.refusal };
  if (emit.state === "down" && emit.discovery) {
    return { daemonState: "down", crashCart: buildCrashCartModel(emit.discovery) };
  }
  if (emit.state === "unverified" && emit.evidence) {
    return { daemonState: "unverified", daemonEvidence: emit.evidence };
  }
  return {};
}

/**
 * Run the public read. Failure is visible and does not authorize recovery effects.
 */
export async function probeCrashCart(runVerb: () => Promise<string>): Promise<CrashCartRenderOpts> {
  try {
    const parsed: unknown = JSON.parse(await runVerb());
    const topRefusal = refusalDocumentOf(parsed, { method: "GET", route: "/healthz", status: guidanceStatusOf(parsed) });
    if (topRefusal) return { refusal: topRefusal };
    if (!isCrashCartEmit(parsed)) {
      return { unavailable: errorDetailOf(parsed) ?? "Crash-cart did not return a daemon verdict." };
    }
    if (parsed.state === "down" && !parsed.discovery && !parsed.refusal) return { unavailable: "Daemon is down; its saved state could not be read." };
    if (parsed.state === "unverified" && !parsed.evidence) return { unavailable: "Daemon state could not be verified; probe evidence is unavailable." };
    return crashCartRenderOpts(parsed);
  } catch (error) {
    return { unavailable: `Startup prerequisite unavailable: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** A person-triggered probe stops recovery in place. */
export function crashCartActionOpts(opts: CrashCartRenderOpts): CrashCartRenderOpts {
  if (!opts.refusal) return opts;
  return { unavailable: formatRefusalMessage(opts.refusal), unavailableExpanded: true, recoveryRefused: true };
}
