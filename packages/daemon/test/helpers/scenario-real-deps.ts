/**
 * Slice 51-02 (L2 test-system) — the REAL-DEPS adapter.
 *
 * Binds the dumb runner core (scenario-runner.ts) to a LIVE scenario-local daemon:
 *   • runAction — maps each action verb to the SHIPPED `rig … --json` invocation
 *     (product-is-truth transport), run as a real subprocess against the daemon.
 *   • observe   — reads a shipped surface via readSurface (bound to the daemon).
 *   • the `daemon` verb drives the scenario-local daemon LIFECYCLE (sigterm/restart)
 *     directly — it is the test harness's own daemon, not a rig subprocess.
 *
 * Verb → shipped `rig` command (traced at 13e26355):
 *   up            → rig up <topology> --json --yes         (captures rigId/rigName)
 *   send          → rig send <to> <text> --json
 *   restart <seat>→ rig launch <rigId> <seat> --json       (seat relaunch/resume;
 *                                                            there is no top-level
 *                                                            `restart` command)
 *   down          → rig down <rigName|rigId> --json --force
 *   daemon {op}   → the ScenarioDaemon lifecycle (sigterm | restart)
 *
 * seed_regression calls an explicitly supplied test fault controller. With no
 * controller it fails loud; a declaration alone never counts as a seeded test.
 * restore/emit/mutate/policy have NO shipped runtime binding at v1
 * (they ride 51-03 / A5 items 6-8) — the adapter FAILS LOUD with a named
 * UnboundActionError rather than fabricating a call (same floor as the FLAG-1
 * `proof` surface: unbound is never silently-skipped).
 *
 * `rigBin` is injected (the single 51-04 container-mode seam); `runRig` is injected
 * so the verb→argv MAPPING is unit-testable without a live daemon.
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runRig as realRunRig, type RigResult, type ScenarioDaemon } from "./scenario-daemon.js";
import { readSurface, sendTuiDrill } from "./scenario-surfaces.js";
import type { ExpectSurface } from "./scenario-schema.js";
import type { ScenarioRunnerDeps, ActionResult } from "./scenario-runner.js";
import type { RunRecord } from "./scenario-run-record.js";

// workspaces-o9o.132: the error lives with the runner core, which turns it into a HEALTHY_ONLY or NOT_RUN verdict; re-exported here for the
// callers that already import it from this adapter.
export { UnboundActionError } from "./scenario-runner.js";
import { UnboundActionError } from "./scenario-runner.js";

/** Why each verb is unbound in host mode, so a NOT RUN or HEALTHY-ONLY report names it (workspaces-o9o.132). */
const UNBOUND_REASONS: Record<string, string> = {
  seed_regression: "host mode has no seed controller; CI arms it",
  emit: "a step-time emit has no binding (ROUTING R-01): the stub runner has no input channel (no stdin reader, no socket, no route), " +
    "so behaviors run only from the launch script it reads at boot; declare env.stub_scripts to deliver a per-seat launch script instead",
  mutate: "no binding at v1 for a structural edit (test-system README, Run status honesty)",
  policy: "no binding at v1 for a policy step (test-system README, Run status honesty)",
  restore: "no binding at v1 for a step-time restore (test-system README, Run status honesty)",
};
const unbound = (verb: string): UnboundActionError => new UnboundActionError(verb, UNBOUND_REASONS[verb] ?? "no binding at v1");

/** The subset of a live ScenarioDaemon the adapter needs (readEnv + lifecycle). */
export type RealDepsDaemon = Pick<ScenarioDaemon, "readEnv" | "baseUrl" | "sigterm" | "restart">;

export interface RealDepsOptions {
  daemon: RealDepsDaemon;
  /** Path to the shipped `rig` bin (the single 51-04 injectable invocation seam). */
  rigBin: string;
  /** Resolved rig-spec path for the `up` verb (the scenario's `topology`). */
  topologyPath: string;
  /**
   * Scratch working directory passed to `rig up --cwd` so a seat's `cwd: "."`
   * resolves under the hermetic scaffold (its managed-file writes — AGENTS.md,
   * the stub readiness sidecar — never pollute the launch cwd). Omitted → the
   * shipped default (the daemon's cwd).
   */
  seatCwd?: string | undefined;
  /** Injected `rig` runner (defaults to the real subprocess runner; tests inject a spy). */
  runRig?: (
    args: string[],
    env: Record<string, string | undefined>,
    rigBin: string,
    timeoutMs?: number,
  ) => Promise<RigResult>;
  /** Injected scenario-local clock (ms) for the poll bound. Defaults to Date.now. */
  now?: () => number;
  /** Injected sleep between polls. Defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Optional run-record sink. */
  appendRecord?: (rec: RunRecord) => void;
  /** The single default within/poll pair. */
  defaults?: { withinMs: number; pollIntervalMs: number };
  /** The v1 runner-internal normalizer seam for the `equals` mode (lock amendment
   *  A-N1: runner-internal interface of record; the DECLARATIVE artifact remains
   *  the only scenario-facing form, rides 51-03, and lowers to this seam). */
  normalizer?: (surface: ExpectSurface, value: unknown) => unknown;
  /** The mission scope reads audit (D3) — threaded from the scenario's
   *  env.scope_mission into `rig scope audit --mission <name> --json`. */
  scopeMission?: string | undefined;
  /** Arm a named, scenario-local test fault (or explicitly record its healthy
   * control). The paired harness owns injection timing and verifies the actual
   * failing observation; this must never invoke a production `rig` command. */
  seedRegression?: (regressionClass: string) => Promise<ActionResult>;
  /** workspaces-o9o.132 (ROUTING R-12): the scenario file's folder, which a per-step `up: {topology: <path>}` is relative to. Host mode
   *  without staged scripts passes it; where it is absent (staged or container topologies) a per-step topology fails loud. */
  scenarioDir?: string | undefined;
  /** workspaces-q0ygw.3.6 (EDG P3f): scenario file folder used to resolve relative workflow spec and --on-receipt file paths even when stub_scripts staging sets scenarioDir=undefined. */
  assetDir?: string | undefined;
  /** workspaces-q0ygw.3.6 (EDG P3f): relative workflow spec path -> git-tracked staged copy inside the hermetic guarded_exec workspace. */
  stagedWorkflowSpecs?: ReadonlyMap<string, string> | undefined;
  /** workspaces-q0ygw.3.6 (EDG P3f): hermetic guarded_exec workspace dir for daemon.restart wait_sentinel confinement. */
  guardedExecRepoDir?: string | undefined;
}

/** `rig up` is heavy (real tmux seat launch) — give it a generous ceiling. */
const UP_TIMEOUT_MS = 120_000;

const fail = (stderr: string): ActionResult => ({ code: 1, stdout: "", stderr });

/** Build the live ScenarioRunnerDeps for the dumb runner core. */
export function buildRealDeps(opts: RealDepsOptions): ScenarioRunnerDeps {
  const { daemon, rigBin, topologyPath } = opts;
  const runRig = opts.runRig ?? realRunRig;

  // Captured from the `up` result so down/restart target the real rig (never fabricated).
  let rigId: string | undefined;
  let rigName: string | undefined;
  // workspaces-o9o.132 (R-12): the further rigs a per-step `up: {topology}` brought up, in order. `down` stops them too, latest first, so a
  // second rig never outlives the scenario; `restart` keeps targeting the scenario's own rig.
  const extraRigs: string[] = [];
  // workspaces-q0ygw.3.6 (EDG P3f): captured ULIDs from workflow and queue_handoff actions for deterministic alias resolution.
  const captured: Map<string, string> = new Map();
  const resolveRef = (raw: string): string => {
    if (!raw.startsWith("$")) return raw;
    const hit = captured.get(raw.slice(1));
    if (hit !== undefined) return hit;
    return raw;
  };
  const resolveAssetPath = (raw: string): string => {
    const staged = opts.stagedWorkflowSpecs?.get(raw);
    if (staged !== undefined) return staged;
    const base = opts.assetDir ?? opts.scenarioDir;
    return base ? resolve(base, raw) : raw;
  };
  const resolveDynamicPacketRef = async (raw: string, instanceId: string): Promise<string> => {
    if (raw.startsWith("$") && raw.endsWith(".currentPacketId")) {
      const show = await runRig(["workflow", "show", instanceId, "--json"], daemon.readEnv, rigBin);
      if (show.code === 0) {
        try {
          const j = JSON.parse(show.stdout) as { currentFrontier?: unknown; frontierPackets?: unknown };
          if (Array.isArray(j.currentFrontier) && typeof j.currentFrontier[0] === "string" && j.currentFrontier[0].length > 0) {
            return j.currentFrontier[0];
          }
          if (Array.isArray(j.frontierPackets) && j.frontierPackets[0] && typeof j.frontierPackets[0] === "object") {
            const qid = (j.frontierPackets[0] as { qitemId?: unknown }).qitemId;
            if (typeof qid === "string" && qid.length > 0) return qid;
          }
        } catch {
          // Fall through to resolveRef
        }
      }
    }
    return resolveRef(raw);
  };
  const waitForSentinelFile = async (filename: string, timeoutMs = 15_000): Promise<boolean> => {
    if (!opts.guardedExecRepoDir) return false;
    const target = join(opts.guardedExecRepoDir, filename);
    const nowFn = opts.now ?? (() => Date.now());
    const sleepFn = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const start = nowFn();
    for (;;) {
      try {
        const lines = readFileSync(target, "utf8").split("\n").filter((l) => l.trim().length > 0);
        if (lines.length > 0) return true;
      } catch {
        // File not yet created.
      }
      if (nowFn() - start >= timeoutMs) return false;
      await sleepFn(50);
    }
  };
  const envWithSession = (session: string | undefined): Record<string, string | undefined> =>
    session ? { ...daemon.readEnv, OPENRIG_SESSION_NAME: session } : daemon.readEnv;
  const strField = (obj: Record<string, unknown>, key: string): string =>
    typeof obj[key] === "string" ? obj[key] : "";

  const runAction = async (verb: string, payload: unknown, seat?: string): Promise<ActionResult> => {
    switch (verb) {
      case "up": {
        const stepTopology = payload && typeof payload === "object" ? (payload as { topology?: unknown }).topology : undefined;
        if (stepTopology !== undefined) {
          if (!opts.scenarioDir) {
            return fail("up: a per-step topology is relative to the scenario file, and this run has no scenario folder to resolve it " +
              "against (a staged or container topology); run the scenario in host mode without env.stub_scripts");
          }
          const extraArgs = ["up", resolve(opts.scenarioDir, stepTopology as string), "--json", "--yes"];
          if (opts.seatCwd) extraArgs.push("--cwd", opts.seatCwd);
          const r = await runRig(extraArgs, daemon.readEnv, rigBin, UP_TIMEOUT_MS);
          try {
            const j = JSON.parse(r.stdout) as Record<string, unknown>;
            const rig = (j["rig"] as Record<string, unknown> | undefined) ?? undefined;
            const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
            const name = str(j["rigName"]) ?? str(rig?.["name"]) ?? str(j["rigId"]) ?? str(rig?.["id"]);
            if (name) extraRigs.push(name);
          } catch { /* non-JSON up output: the rig is not tracked, and its down will not run */ }
          return r;
        }
        const upArgs = ["up", topologyPath, "--json", "--yes"];
        if (opts.seatCwd) upArgs.push("--cwd", opts.seatCwd);
        const r = await runRig(upArgs, daemon.readEnv, rigBin, UP_TIMEOUT_MS);
        // workspaces-o9o.29: a failed up (a seat that never became ready) still created its rig, so its ids are
        // captured too, when its output names them, and a later `down` stops what it started.
        try {
          const j = JSON.parse(r.stdout) as Record<string, unknown>;
          const rig = (j["rig"] as Record<string, unknown> | undefined) ?? undefined;
          const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
          rigId = str(j["rigId"]) ?? str(rig?.["id"]) ?? rigId;
          rigName = str(j["rigName"]) ?? str(rig?.["name"]) ?? rigName;
        } catch {
          /* non-JSON up output — leave the rig ids uncaptured; down/restart will fail loud */
        }
        return r;
      }
      case "send": {
        const p = (payload && typeof payload === "object" ? payload : {}) as { to?: string; text?: string };
        const to = p.to ?? seat;
        const text = p.text ?? "";
        if (!to) return fail("send: no recipient (payload.to or a seat is required)");
        return runRig(["send", to, text, "--json"], daemon.readEnv, rigBin);
      }
      case "restart": {
        // Seat relaunch/resume — rig launch <rigId> <seat>. Distinct from the
        // `daemon` verb (which restarts the scenario-local DAEMON, not a seat).
        const node = typeof payload === "string" ? payload : seat;
        const target = rigId ?? rigName;
        if (!target) return fail("restart: no rig brought up yet (no rigId/rigName captured from `up`)");
        if (!node) return fail("restart: no seat named (restart <seat>)");
        return runRig(["launch", target, node, "--json"], daemon.readEnv, rigBin);
      }
      case "down": {
        const target = rigName ?? rigId;
        if (!target) return fail("down: no rig brought up yet (no rigId/rigName captured from `up`)");
        // R-12: the further rigs first, latest first; the first failure is the result.
        for (const extra of [...extraRigs].reverse()) {
          const r = await runRig(["down", extra, "--json", "--force"], daemon.readEnv, rigBin);
          if (r.code !== 0) return r;
        }
        extraRigs.length = 0;
        return runRig(["down", target, "--json", "--force"], daemon.readEnv, rigBin);
      }
      case "daemon": {
        const p = (payload && typeof payload === "object" ? payload : {}) as { op?: string; wait_sentinel?: string };
        const op = p.op;
        if (op === "sigterm") { await daemon.sigterm(); return { code: 0, stdout: "", stderr: "" }; }
        if (op === "restart") {
          if (typeof p.wait_sentinel === "string" && p.wait_sentinel.length > 0) {
            const seen = await waitForSentinelFile(p.wait_sentinel);
            if (!seen) {
              return fail(`daemon restart: timed out waiting for guarded_exec sentinel ${JSON.stringify(p.wait_sentinel)} to be written before restart`);
            }
          }
          await daemon.restart();
          return { code: 0, stdout: "", stderr: "" };
        }
        return fail(`daemon: unknown op ${JSON.stringify(op)} (allowed: sigterm, restart)`);
      }
      case "tui": {
        // workspaces-o9o.172: one drill line to the scenario's TUI socket (sendTuiDrill re-checks the payload); never the rig CLI.
        try {
          const reply = await sendTuiDrill(daemon.readEnv, payload);
          const accepted = !!reply && typeof reply === "object" && (reply as { ok?: unknown }).ok === true;
          return accepted ? { code: 0, stdout: JSON.stringify(reply), stderr: "" }
            : fail(`tui: the TUI did not accept the line: ${JSON.stringify(reply)}`);
        } catch (e) {
          return fail(e instanceof Error ? e.message : String(e));
        }
      }
      case "workflow": {
        const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
        const op = strField(p, "op");
        const alias = typeof p["as"] === "string" ? p["as"] : undefined;
        let args: string[];
        let session: string | undefined;
        if (op === "instantiate") {
          const specPath = resolveAssetPath(strField(p, "spec"));
          session = strField(p, "created_by");
          args = [
            "workflow", "instantiate", specPath,
            "--root-objective", strField(p, "root_objective"),
            "--created-by", session,
          ];
          if (typeof p["entry_owner"] === "string") args.push("--entry-owner", p["entry_owner"]);
          if (typeof p["rig"] === "string") args.push("--rig", p["rig"]);
          args.push("--json");
        } else if (op === "project") {
          session = strField(p, "actor_session");
          const resolvedInstance = resolveRef(strField(p, "instance"));
          const resolvedPacket = await resolveDynamicPacketRef(strField(p, "current_packet"), resolvedInstance);
          args = [
            "workflow", "project",
            "--instance", resolvedInstance,
            "--current-packet", resolvedPacket,
            "--exit", strField(p, "exit"),
            "--actor-session", session,
          ];
          if (typeof p["result_note"] === "string") args.push("--result-note", p["result_note"]);
          if (typeof p["blocked_on"] === "string") args.push("--blocked-on", p["blocked_on"]);
          if (typeof p["next_owner"] === "string") args.push("--next-owner", p["next_owner"]);
          args.push("--json");
        } else if (op === "validate") {
          args = ["workflow", "validate", resolveAssetPath(strField(p, "spec")), "--json"];
        } else if (op === "route") {
          session = strField(p, "actor_session");
          args = [
            "workflow", "route", resolveRef(strField(p, "instance")),
            "--to", strField(p, "to"),
            "--actor-session", session,
          ];
          if (typeof p["packet"] === "string") args.push("--packet", resolveRef(p["packet"]));
          if (typeof p["reason"] === "string") args.push("--reason", p["reason"]);
          args.push("--json");
        } else if (op === "resume") {
          session = strField(p, "actor_session");
          args = [
            "workflow", "resume", resolveRef(strField(p, "instance")),
            "--actor-session", session,
          ];
          if (typeof p["decision"] === "string") args.push("--decision", p["decision"]);
          const occ = typeof p["occurrence"] === "string" ? p["occurrence"] : typeof p["occurrence_id"] === "string" ? p["occurrence_id"] : undefined;
          if (occ !== undefined) args.push("--occurrence", resolveRef(occ));
          args.push("--json");
        } else if (op === "abort") {
          session = strField(p, "actor_session");
          args = [
            "workflow", "abort", resolveRef(strField(p, "instance")),
            "--actor-session", session,
            "--reason", strField(p, "reason"),
            "--json",
          ];
        } else {
          return fail(`workflow: unknown op ${JSON.stringify(op)}`);
        }
        const r = await runRig(args, envWithSession(session), rigBin);
        if (r.code === 0) {
          try {
            const j = JSON.parse(r.stdout) as Record<string, unknown>;
            const inst = (j["instance"] as Record<string, unknown> | undefined) ?? undefined;
            const instanceId = typeof inst?.["instanceId"] === "string" ? inst["instanceId"] : undefined;
            const packetId =
              typeof j["entryQitemId"] === "string" ? j["entryQitemId"]
              : typeof j["nextQitemId"] === "string" ? j["nextQitemId"]
              : typeof j["newPacketId"] === "string" ? j["newPacketId"]
              : undefined;
            if (instanceId) {
              captured.set("last_workflow", instanceId);
              if (alias) captured.set(`${alias}.instanceId`, instanceId);
            }
            if (packetId) {
              captured.set("last_packet", packetId);
              if (alias) captured.set(`${alias}.packetId`, packetId);
            }
          } catch {
            // Non-JSON stdout is left uncaptured.
          }
        }
        return r;
      }
      case "queue_handoff": {
        const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
        const qitem = resolveRef(strField(p, "qitem"));
        const from = strField(p, "from");
        const to = strField(p, "to");
        const alias = typeof p["as"] === "string" ? p["as"] : undefined;
        const subcmd = p["complete"] === true ? "handoff-and-complete" : "handoff";
        const args = ["queue", subcmd, qitem, "--to", to];
        if (typeof p["host"] === "string") args.push("--host", p["host"]);
        if (typeof p["on_receipt"] === "string") args.push("--on-receipt", resolveAssetPath(p["on_receipt"]));
        if (typeof p["body"] === "string") args.push("--body", p["body"]);
        if (typeof p["summary"] === "string") args.push("--summary", p["summary"]);
        if (typeof p["note"] === "string") args.push("--note", p["note"]);
        if (Array.isArray(p["tags"])) {
          const tags = p["tags"].filter((t): t is string => typeof t === "string" && t.length > 0);
          if (tags.length > 0) args.push("--tags", tags.join(","));
        }
        if (p["nudge"] === false) args.push("--no-nudge");
        args.push("--json");
        const r = await runRig(args, envWithSession(from), rigBin);
        if (r.code === 0) {
          try {
            const j = JSON.parse(r.stdout) as Record<string, unknown>;
            const created = (j["created"] as Record<string, unknown> | undefined) ?? undefined;
            const cont = (j["continuation"] as Record<string, unknown> | undefined) ?? undefined;
            const qitemId = typeof created?.["qitemId"] === "string" ? created["qitemId"] : undefined;
            const graphId = typeof cont?.["graphId"] === "string" ? cont["graphId"] : undefined;
            if (qitemId) {
              captured.set("last_qitem", qitemId);
              if (alias) captured.set(`${alias}.qitemId`, qitemId);
            }
            if (graphId) {
              captured.set("last_graph", graphId);
              if (alias) captured.set(`${alias}.graphId`, graphId);
            }
          } catch {
            // Non-JSON stdout is left uncaptured.
          }
        }
        return r;
      }
      case "queue_update": {
        const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
        const qitem = resolveRef(strField(p, "qitem"));
        const actor = strField(p, "actor");
        const state = strField(p, "state");
        const args = ["queue", "update", qitem, "--state", state];
        if (typeof p["closure_reason"] === "string") args.push("--closure-reason", p["closure_reason"]);
        if (typeof p["note"] === "string") args.push("--note", p["note"]);
        if (typeof p["summary"] === "string") args.push("--summary", p["summary"]);
        if (typeof p["evidence_ref"] === "string") args.push("--evidence-ref", p["evidence_ref"]);
        args.push("--json");
        return runRig(args, envWithSession(actor), rigBin);
      }
      case "seed_regression": {
        const regressionClass = payload && typeof payload === "object"
          ? (payload as { class?: unknown }).class : undefined;
        if (typeof regressionClass !== "string" || regressionClass.length === 0) {
          return fail("seed_regression: a non-empty class is required");
        }
        if (!opts.seedRegression) throw unbound(verb);
        return opts.seedRegression(regressionClass);
      }
      default:
        // restore / emit / mutate / policy — no shipped binding at v1.
        throw unbound(verb);
    }
  };

  const observe = (
    surface: ExpectSurface,
    o: {
      seat?: string | undefined;
      since?: number;
      view?: string | undefined;
      instance?: string | undefined;
      graphId?: string | undefined;
    },
  ): Promise<unknown> =>
    readSurface(
      surface,
      { rigBin, readEnv: daemon.readEnv, baseUrl: daemon.baseUrl },
      {
        seat: o.seat,
        scopeMission: opts.scopeMission,
        ...(o.since !== undefined ? { since: o.since } : {}),
        ...(o.view !== undefined ? { view: o.view } : {}),
        ...(o.instance !== undefined ? { instance: resolveRef(o.instance) } : {}),
        ...(o.graphId !== undefined ? { graphId: resolveRef(o.graphId) } : {}),
      },
    );

  return {
    runAction,
    observe,
    now: opts.now ?? (() => Date.now()),
    sleep: opts.sleep ?? ((ms: number) => new Promise((res) => setTimeout(res, ms))),
    appendRecord: opts.appendRecord,
    defaults: opts.defaults ?? { withinMs: 15_000, pollIntervalMs: 250 },
    normalizer: opts.normalizer,
  };
}
