// The daemon child for test/delivery-review.real.test.ts, from the QA reviewer's kit: createDaemon's real ports and a real HTTP listener for the
// relay, on a private port. The hop is wrapped only to log and, on `fast_hop`, to return at once as the socket hop does.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import type { ClaudeNativeInbox } from "../../src/domain/claude-native-inbox.js";
import type { LastHop } from "../../src/domain/seat-messaging/ports.js";
import { createDaemon } from "../../src/startup.js";
import { readOrCreateTerminalToken } from "../../src/adapters/terminal-token-file.js";
import { decideTerminalToken } from "../../src/domain/terminal-token-policy.js";
import { nodeId as mintNodeId } from "../../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../../src/domain/session-name.js";
const { MPD_DB: db, MPD_DIR: dir, MPD_CRASH: crash = "none", DELIVERY_PORT: port, DELIVERY_TIMING: timing, DELIVERY_BODY_GRACE_MS: grace } = process.env;
if (!db || !dir) throw new Error("MPD_DB and MPD_DIR are required");
// workspaces-lxf5: this child serves createDaemon's app itself, so it decides the terminal token as startServer does (the environment's,
// else <OPENRIG_HOME>/terminal-token, made when absent); a daemon holding none refuses every socket write. A private home is required, so
// the child never reads or makes the live instance's token.
const openrigHome = process.env.OPENRIG_HOME;
if (!openrigHome) throw new Error("OPENRIG_HOME (a private home) is required");
const terminalBearerToken = decideTerminalToken({ envToken: process.env.OPENRIG_TERMINAL_BEARER_TOKEN, readOrCreateFile: () => readOrCreateTerminalToken(openrigHome) });
const note = (line: string) => appendFileSync(join(dir, "hop.log"), `${line}\n`);
const hang = () => new Promise<never>(() => undefined);
const noted = (hop: LastHop): LastHop => ({
  forget: (seat) => hop.forget?.(seat),
  attempt: async (message, custody) => {
    const id = message.ids[0];
    note(`claimed ${id}`);
    if (crash === "before_bytes") return hang();
    // The socket hop's shape: the write returns in ms and the prompt lands later. Real paste underneath, the pump just isn't kept waiting.
    if (crash === "fast_hop") { void hop.attempt(message, custody).catch(() => undefined); return { kind: "sent" as const }; }
    const result = await hop.attempt(message, custody);
    note(`${result.kind === "paused" ? `paused:${result.reason}` : result.kind} ${id}`);
    if (crash === "after_bytes" && result.kind === "sent") return hang();
    return result;
  },
});
let inbox: ClaudeNativeInbox | undefined;
const daemon = await createDaemon({
  dbPath: db,
  terminalBearerToken,
  onClaudeInboxReady: (ready) => { inbox = ready; },
  wrapSeatMessagingPorts: (ports) => ({ gateFor: (seat, target) => ports.gateFor(seat, target), hopFor: (seat, target) => { const hop = ports.hopFor(seat, target); return hop ? noted(hop) : null; } }),
  ...(grace ? { seatGateBodyGraceMs: Number(grace) } : {}),
  messagePumpTiming: timing ? JSON.parse(timing) : { tickMs: 40, pauseRecheckMs: 80, backoffMs: [300, 300, 300] },
});
if (port) await new Promise<void>((ok) => serve({ fetch: daemon.app.fetch, port: Number(port), hostname: "127.0.0.1" }, () => ok()));
note("booted");
const register = join(dir, "register-claude");
let registered = false;
setInterval(() => {
  if (registered || !existsSync(register)) return;
  registered = true;
  const input = JSON.parse(readFileSync(register, "utf8")) as { nodeId: string; sessionName: string; transcriptPath: string };
  void inbox?.registerEndpoint({ ...input, nodeId: mintNodeId(input.nodeId), sessionName: mintSessionName(input.sessionName), generation: null, socketPath: join(dir, "no.sock"), claudePid: process.pid, execPath: null }).then(() => note("registered"));
}, 50).unref();
setInterval(() => undefined, 60_000);
