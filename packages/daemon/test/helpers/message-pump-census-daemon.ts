// The real daemon for the census crash table: createDaemon with its real RuntimeSeatPorts, real hop, real gate reader and real hook-store
// layout. The only additions are a short schedule, and MPD_CRASH, which hangs one attempt at a named point so the parent can SIGKILL there.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ClaudeNativeInbox } from "../../src/domain/claude-native-inbox.js";
import type { LastHop } from "../../src/domain/seat-messaging/ports.js";
import { createDaemon } from "../../src/startup.js";
import { nodeId as mintNodeId } from "../../src/domain/node-id.js";
import { sessionName as mintSessionName, type SessionName } from "../../src/domain/session-name.js";
import { must } from "./must.js";

const { MPD_DB: db, MPD_DIR: dir, MPD_CRASH: crash = "none" } = process.env;
if (!db || !dir) throw new Error("MPD_DB and MPD_DIR are required");
// message-pump-census-daemon is spawned in PrivateCore's scrubbed env without VITEST=true or hermetic-env.setup.ts;
// disable kernel auto-boot (CLI auth probes), GitHub plugin auto-fetch (5 s timeout), and host memory kill authority
// during boot (matching test/helpers/delivery-daemon.ts, workspaces-l871).
process.env["OPENRIG_NO_KERNEL"] ??= "1";
process.env["OPENRIG_NO_PLUGIN_FETCH"] ??= "1";
process.env["OPENRIG_HOST_MEMORY_WATCH_KILL"] ??= "0";
const note = (line: string) => { appendFileSync(join(dir, "hop.log"), `${line}\n`); };
const hang = () => new Promise<never>(() => undefined);

const noted = (hop: LastHop): LastHop => ({
  forget: (seat) => hop.forget?.(seat),
  attempt: async (message, custody) => {
    const id = message.ids[0];
    note(`claimed ${id}`);
    if (crash === "before_bytes") return hang();
    const result = await hop.attempt(message, custody);
    note(`${result.kind === "paused" ? `paused:${result.reason}` : result.kind} ${id}`);
    if (crash === "after_bytes" && result.kind === "sent") return hang();
    return result;
  },
});

let reconcileSeat: ((sessionName: SessionName, threadId: string | null) => Promise<void>) | undefined;
let inbox: ClaudeNativeInbox | undefined;
// Record entry into daemon boot once static ESM/tsx imports finish so hopSaw's waitBound.observe() sees genuine
// boot progress without masking a child that stalls before its first hop line (workspaces-l871).
note("starting");
const daemon = await createDaemon({
  dbPath: db,
  onClaudeInboxReady: (ready) => { inbox = ready; },
  onCodexReconcileReady: (reconcile) => { reconcileSeat = reconcile; },
  wrapSeatMessagingPorts: (ports) => ({ gateFor: (seat, target) => ports.gateFor(seat, target), hopFor: (seat, target) => { const hop = ports.hopFor(seat, target); return hop ? noted(hop) : null; } }),
  pluginReleaseClient: null,
  messagePumpTiming: { tickMs: 40, pauseRecheckMs: 80, backoffMs: [300, 300, 300] },
});
note("booted");
if (process.env["MPD_SEND"]) {
  const { seat, id, body } = JSON.parse(process.env["MPD_SEND"]) as { seat: string; id: string; body: string };
  const result = await must(daemon.deps.sessionTransport).send(seat, body, { deliveryId: id, actorSession: "lead@cr" });
  note(`transport ${id} ${result.reason ?? ""} sent=${String(result.sent)}`);
}
// A seat restart's reconcile: startup's own closure. The parent asks by making this file.
const reconcile = join(dir, "reconcile");
const seat = process.env["MPD_SEAT"];
setInterval(() => {
  if (!seat || !existsSync(reconcile)) return;
  void reconcileSeat?.(mintSessionName(seat), null).then(() => {
    note("reconciled");
    appendFileSync(reconcile + ".done", "x");
  });
}, 50).unref();
// A new Claude process on the seat: the daemon's own registration, as the relay's SessionStart makes it.
const register = join(dir, "register-claude");
let registered = false;
setInterval(() => {
  if (registered || !existsSync(register)) return;
  registered = true;
  const input = JSON.parse(readFileSync(register, "utf8")) as { nodeId: string; sessionName: string; transcriptPath: string };
  void inbox?.registerEndpoint({ ...input, nodeId: mintNodeId(input.nodeId), sessionName: mintSessionName(input.sessionName), generation: null, socketPath: join(dir, "no.sock"), claudePid: process.pid, execPath: null }).then(() => { note("registered"); });
}, 50).unref();
setInterval(() => undefined, 60_000);
