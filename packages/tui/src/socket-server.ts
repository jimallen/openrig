// Control-socket adapter — the "addressable-screen API" adopted by the Phase-0
// spike verdict. One command per line; every line gets a one-line JSON reply.
//
// STANDING ARCH CONSTRAINT (arch-lead post-spike-review; same class as the
// BR-9 ACTIONS guard — the socket is a NAMED boundary-erosion point):
//   1. Every socket command goes through the ONE resolver/mutation path
//      (parseCommand → dispatch). No programmatic shortcut may mutate state
//      outside it, ever.
//   2. Socket verbs stay OBSERVE / NAVIGATE / DRIVE-STRUCTURE only. No
//      ACT/PRODUCE verb lands here because the socket is an API. Any extension
//      crossing either line routes to arch-lead BEFORE building.
// The only non-grammar verb is "state" — a read-only state query (OBSERVE).
import { describeView, utf8Bytes, VIEW_DIGEST_LIMITS, VIEW_REPLY_MAX_BYTES } from "./observe/view-digest.js";
import { assertInstanceId } from "./instance-id.js";
import type { FleetSnapshot, LoadState } from "./types.js";
import net from "node:net";
import { StringDecoder } from "node:string_decoder";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { parseCommand } from "./grammar.js";
import { serializeCommands } from "./commands/registry.js";
import type { RecentTransitionSnap, ViewState, ViewStateStore, ViewTab } from "./types.js";

/** macOS sun_path caps unix-socket paths at ~104 bytes; guard with margin. */
export const MAX_SOCKET_PATH_BYTES = 100;

/** Where the view is, as an address the control socket can answer with and accept back. */
export interface ControlSocketAddress {
  instance: string; section: string; host?: string | undefined; rig?: string | undefined; pod?: string | undefined; agent?: string | undefined; spec?: string | undefined; mission?: string; slice?: string; path: string;
}
/** The control socket's answer to `state`: what the screen shows and whether a drill is still resolving. */
export interface ControlSocketState {
  ok: boolean; resolving?: string; notice?: string; screen: string; drill: string[]; filter: string | undefined; viewTab: ViewTab;
  timeZone: string; timeZoneWarning: string | null; timeZoneHelp: boolean; recentEvent: RecentTransitionSnap | undefined;
  address: ControlSocketAddress; copyMode: boolean; error: string | undefined;
}

export function describeState(state: ViewState): ControlSocketState {
  const named = new Map(state.drill.map((item) => [item.kind, item.name]));
  const mission = state.scopesSelected?.mission ?? state.scopesMission ?? undefined;
  const slice = state.scopesSelected?.slice
    ?? (state.executionOpen?.startsWith("slice:") ? state.executionOpen.slice("slice:".length) : undefined);
  const parts = [
    `instance:${state.instanceId}`,
    `section:${state.section}`,
    ...state.drill.map((item) => `${item.kind}:${item.name}`),
    ...(mission ? [`mission:${mission}`] : []),
    ...(slice ? [`slice:${slice}`] : []),
  ];
  const pending = state.pendingDrill;
  return {
    ok: !state.lastError,
    // Not done yet: the address resolves when Topology's read settles; `state` reports the outcome.
    ...(pending ? {
      resolving: `${pending.resource} ${pending.name}`,
      notice: `Switched to Topology; resolving ${pending.resource} "${pending.name}" once its read settles. Send "state" for the result.`,
    } : {}),
    screen: state.section,
    drill: state.drill.map((d) => `${d.kind}:${d.name}`),
    filter: state.filter || undefined,
    viewTab: state.viewTab,
    timeZone: state.timeZone,
    timeZoneWarning: state.timeZoneWarning,
    timeZoneHelp: state.timeZoneHelp,
    recentEvent: state.recentOpen ?? undefined,
    address: {
      instance: state.instanceId,
      section: state.section,
      ...(named.get("host") ? { host: named.get("host") } : {}),
      ...(named.get("rig") ? { rig: named.get("rig") } : {}),
      ...(named.get("pod") ? { pod: named.get("pod") } : {}),
      ...(named.get("agent") ? { agent: named.get("agent") } : {}),
      ...(named.get("spec") ? { spec: named.get("spec") } : {}),
      ...(mission ? { mission } : {}),
      ...(slice ? { slice } : {}),
      path: parts.join("/"),
    },
    copyMode: state.copyMode,
    error: state.lastError ?? undefined,
  };
}

/** Default socket home follows the shipped OPENRIG_HOME convention
 * (openrig-compat: ~/.openrig), herdr-style env override on top. */
export function defaultSocketPath(instanceId: string): string {
  const override = process.env["OPENRIG_TUI_SOCKET"];
  if (override) return override;
  const home = process.env["OPENRIG_HOME"] ?? path.join(os.homedir(), ".openrig");
  return path.join(home, "run", `tui-${instanceId}.sock`);
}

export interface ControlSocket {
  path: string;
  close(): Promise<void>;
}

interface ControlSocketOptions {
  socketPath: string;
  view: ViewStateStore;
  onMutation?: () => void;
  /** I5 — live command context supplier (from the C3 detector); default standard. */
  currentContext?: () => string;
  /** Standalone terminals can use an independent endpoint on a collision. */
  fallbackOnCollision?: boolean;
  /** workspaces-o9o.172 — the snapshot every topology view is rendered from, and its load state, for the read-only "view" verb. */
  observeView?: () => { snapshot: FleetSnapshot; load: LoadState | null };
}

export async function createControlSocket(options: ControlSocketOptions): Promise<ControlSocket> {
  try {
    return await createReservedControlSocket(options);
  } catch (error) {
    if (!options.fallbackOnCollision || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    const directory = path.dirname(options.socketPath);
    const suffix = `-${String(process.pid)}-${randomUUID().slice(0, 8)}.sock`;
    const budget = MAX_SOCKET_PATH_BYTES - Buffer.byteLength(directory + path.sep + suffix);
    if (budget < 0) {
      throw new Error(`socket runtime directory is too long for an independent control endpoint: ${directory} — use a shorter $OPENRIG_HOME/run or --socket path`, { cause: error });
    }
    const stem = Array.from(path.basename(options.socketPath, ".sock"));
    while (Buffer.byteLength(stem.join("")) > budget) stem.pop();
    const alternate = path.join(directory, stem.join("") + suffix);
    // Use ordinary exclusive bind/recovery checks for the new path as well.
    return createReservedControlSocket({ ...options, socketPath: alternate });
  }
}

/** Publish the PID before the exclusive name exists, so a killed writer cannot
 * leave an empty reservation with no identifiable owner. */
function publishRecoveryReservation(reservation: string): () => void {
  const temporary = path.join(path.dirname(reservation), `.tui-lock-${String(process.pid)}-${randomUUID()}.tmp`);
  let fd: number | undefined = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(fd, `${String(process.pid)}\n`);
    const owned = fs.fstatSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.linkSync(temporary, reservation);
    return () => {
      try {
        const current = fs.lstatSync(reservation);
        if (current.dev === owned.dev && current.ino === owned.ino) fs.unlinkSync(reservation);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    fs.unlinkSync(temporary);
  }
}

/** Only ESRCH proves a PID is dead; live, inaccessible and legacy reservations
 * remain protected. PID reuse can conservatively keep a reservation alive. */
function abandonedRecoveryReservation(reservation: string): fs.Stats | undefined {
  try {
    const stat = fs.lstatSync(reservation);
    if (!stat.isFile() || stat.size > 32 || (process.getuid && stat.uid !== process.getuid())) return;
    const text = fs.readFileSync(reservation, "utf8").trim();
    if (!/^\d+$/.test(text)) return;
    const pid = Number(text);
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return;
    try { process.kill(pid, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return stat;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "EACCES" && code !== "EPERM") throw error;
  }
  return undefined;
}

function recoveryReservationError(reservation: string): Error {
  return Object.assign(new Error(`Control socket recovery reservation exists: ${reservation}. Confirm no launcher is recovering this socket before removing that file.`), { code: "EADDRINUSE" });
}

/** Serialize abandoned-lock reclamation by the old inode, then recheck it.
 * The claim uses the same PID protocol, so a killed reclaimer can also recover.
 * A bounded chain of interruptions fails closed rather than recursing forever. */
function acquireRecoveryReservation(reservation: string, depth = 0): () => void {
  try { return publishRecoveryReservation(reservation); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const abandoned = abandonedRecoveryReservation(reservation);
  if (!abandoned || depth >= 8) throw recoveryReservationError(reservation);
  const identity = createHash("sha256").update(`${String(abandoned.dev)}:${String(abandoned.ino)}`).digest("hex").slice(0, 24);
  const claim = path.join(path.dirname(reservation), `.tui-reclaim-${identity}.lock`);
  const releaseClaim = acquireRecoveryReservation(claim, depth + 1);
  try {
    const current = abandonedRecoveryReservation(reservation);
    if (!current || current.dev !== abandoned.dev || current.ino !== abandoned.ino) throw recoveryReservationError(reservation);
    fs.unlinkSync(reservation);
    try { return publishRecoveryReservation(reservation); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw recoveryReservationError(reservation);
      throw error;
    }
  } finally { releaseClaim(); }
}

async function createReservedControlSocket(options: ControlSocketOptions): Promise<ControlSocket> {
  const { socketPath, view, onMutation } = options;
  // Every reply carries the instance id in its envelope, which the "view" bound cannot shrink: it is checked here, before the
  // socket binds, and captured, so the replies carry the id that was checked whatever is later assigned to the store (verify-qa2).
  const instanceId = view.instanceId;
  assertInstanceId(instanceId);
  const currentContext = options.currentContext ?? (() => "standard");
  const bytes = Buffer.byteLength(socketPath);
  if (bytes > MAX_SOCKET_PATH_BYTES) {
    throw new Error(
      `socket path too long (${String(bytes)} bytes; unix sun_path caps ~104): ${socketPath} — use a short runtime dir (default: $OPENRIG_HOME/run)`,
    );
  }
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });

  const server = net.createServer((conn) => {
    let buf = "";
    const decoder = new StringDecoder("utf8");
    conn.on("data", (d) => {
      buf += decoder.write(d);
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        // REGISTRY I4 — the second OBSERVE verb: the registry projection with LIVE
        // per-session availability (one serializer, PM pin 2; context pin 3). Read-only —
        // stays inside the arch constraint's OBSERVE class beside "state".
        if (line === "commands") {
          conn.write(
            JSON.stringify({ ok: true, instanceId, commands: serializeCommands(currentContext()) }) + "\n",
          );
          continue;
        }
        // workspaces-o9o.172 — the third OBSERVE verb: a bounded digest of the world the TUI renders (names and status only). Read-only:
        // it never reaches the dispatch below and never calls onMutation. A TUI started without the port answers ok:false, not a view.
        if (line === "view") {
          const observed = options.observeView?.();
          // The bound is on the whole encoded line (verify-qa2): the digest gets VIEW_REPLY_MAX_BYTES less this envelope's own bytes.
          const envelopeBytes = utf8Bytes(JSON.stringify({ ok: true, instanceId, view: null })) - "null".length + "\n".length;
          conn.write(
            JSON.stringify(observed
              ? { ok: true, instanceId, view: describeView(observed, VIEW_DIGEST_LIMITS, VIEW_REPLY_MAX_BYTES - envelopeBytes) }
              : { ok: false, instanceId, error: "this TUI does not observe a snapshot" }) + "\n",
          );
          continue;
        }
        if (line === "state") {
          conn.write(
            JSON.stringify({ ok: true, instanceId, state: describeState(view.get()) }) + "\n",
          );
          continue;
        }
        // The one mutation path: grammar → dispatch. Nothing else.
        const next = view.dispatch(parseCommand(line, view.get().sections));
        conn.write(JSON.stringify(describeState(next)) + "\n");
        onMutation?.();
      }
    });
  });

  const listen = () => new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  try {
    await listen();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    // All supported recoverers reserve this path before probing/unlinking.
    const reservation = `${socketPath}.recovery.lock`;
    const releaseReservation = acquireRecoveryReservation(reservation);
    try {
      // An existing path may belong to another running TUI. Only a refused
      // connection to an unchanged, owned socket proves a stale launcher.
      const before = fs.lstatSync(socketPath);
      if (!before.isSocket() || (process.getuid && before.uid !== process.getuid())) throw error;
      const stale = await new Promise<boolean>((resolve) => {
        const probe = net.createConnection(socketPath);
        probe.setTimeout(1000);
        const finish = (value: boolean) => { probe.destroy(); resolve(value); };
        probe.once("connect", () => { finish(false); });
        probe.once("timeout", () => { finish(false); });
        probe.once("error", (cause: NodeJS.ErrnoException) => { finish(cause.code === "ECONNREFUSED"); });
      });
      const after = fs.lstatSync(socketPath);
      if (!stale || before.dev !== after.dev || before.ino !== after.ino) throw error;
      fs.unlinkSync(socketPath);
      await listen();
    } finally {
      releaseReservation();
    }
  }
  return {
    path: socketPath,
    close: () => new Promise<void>((resolve) => server.close(() => { resolve(); })),
  };
}
