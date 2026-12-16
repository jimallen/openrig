// The daemon child for test/delivery-review.real.test.ts, from the QA reviewer's kit: createDaemon's real ports and a real HTTP listener for the
// relay, on a private port. The hop is wrapped only to log and, on `fast_hop`, to return at once as the socket hop does.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import type { ClaudeNativeInbox } from "../../src/domain/claude-native-inbox.js";
import type { LastHop } from "../../src/domain/seat-messaging/ports.js";
import { createDaemon } from "../../src/startup.js";
import { nodeId as mintNodeId } from "../../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../../src/domain/session-name.js";
const { MPD_DB: db, MPD_DIR: dir, MPD_CRASH: crash = "none", DELIVERY_PORT: port, DELIVERY_TIMING: timing, DELIVERY_BODY_GRACE_MS: grace, DELIVERY_FIRST_HOP_DELAY_MS: firstHopDelay = "0" } = process.env;
if (!db || !dir) throw new Error("MPD_DB and MPD_DIR are required");
const firstHopDelayMs = Number(firstHopDelay);
let fastHopAttempts = 0;
let fastHopChain: Promise<void> = Promise.resolve();
// A private home is required, so the child never touches the live instance's state. workspaces-06u5: the daemon holds no token; its loopback
// listener here is the test listener, which the peer-trust gate reads as this host.
const openrigHome = process.env["OPENRIG_HOME"];
if (!openrigHome) throw new Error("OPENRIG_HOME (a private home) is required");
// delivery-daemon is spawned in a hand-built env without VITEST=true or hermetic-env.setup.ts;
// disable kernel auto-boot (CLI auth probes) and GitHub plugin auto-fetch (5 s timeout) during boot.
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
    // The socket hop's shape: the write returns in ms and the prompt lands later. Real paste underneath, the pump just isn't kept waiting.
    // Serialize background pastes so a forced slow first hop (workspaces-m8er) never interleaves bytes with a retry paste.
    if (crash === "fast_hop") {
      const delay = ++fastHopAttempts === 1 ? firstHopDelayMs : 0;
      const run = () => {
        fastHopChain = fastHopChain.then(() => hop.attempt(message, custody).then(() => undefined, () => undefined));
      };
      if (delay > 0) setTimeout(run, delay);
      else run();
      return { kind: "sent" as const };
    }
    const result = await hop.attempt(message, custody);
    note(`${result.kind === "paused" ? `paused:${result.reason}` : result.kind} ${id}`);
    if (crash === "after_bytes" && result.kind === "sent") return hang();
    return result;
  },
});
let inbox: ClaudeNativeInbox | undefined;
// Record entry into daemon boot once static ESM/tsx imports finish so hopSaw's waitBound.observe() sees genuine
// boot progress without masking a child that stalls before its first hop line (matching message-pump-census-daemon.ts, workspaces-9bd48).
note("starting");
const daemon = await createDaemon({
  dbPath: db,
  onClaudeInboxReady: (ready) => { inbox = ready; },
  wrapSeatMessagingPorts: (ports) => ({ gateFor: (seat, target) => ports.gateFor(seat, target), hopFor: (seat, target) => { const hop = ports.hopFor(seat, target); return hop ? noted(hop) : null; } }),
  ...(grace ? { seatGateBodyGraceMs: Number(grace) } : {}),
  pluginReleaseClient: null,
  messagePumpTiming: timing ? (JSON.parse(timing) as NonNullable<Parameters<typeof createDaemon>[0]>["messagePumpTiming"]) : { tickMs: 40, pauseRecheckMs: 80, backoffMs: [300, 300, 300] },
});
if (port) await new Promise<void>((ok) => serve({ fetch: daemon.app.fetch, port: Number(port), hostname: "127.0.0.1" }, () => { ok(); }));
note("booted");
const register = join(dir, "register-claude");
let registered = false;
setInterval(() => {
  if (registered || !existsSync(register)) return;
  registered = true;
  const input = JSON.parse(readFileSync(register, "utf8")) as { nodeId: string; sessionName: string; transcriptPath: string };
  void inbox?.registerEndpoint({ ...input, nodeId: mintNodeId(input.nodeId), sessionName: mintSessionName(input.sessionName), generation: null, socketPath: join(dir, "no.sock"), claudePid: process.pid, execPath: null }).then(() => { note("registered"); });
}, 50).unref();
setInterval(() => undefined, 60_000);
