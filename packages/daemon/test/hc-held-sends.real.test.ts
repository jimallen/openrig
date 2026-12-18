// @gate-subprocess-targets: packages/daemon/test/fixtures/hc-held-send-owner.mts
// workspaces-xquh: what herdr-core 0.1.22 and 0.1.23 do with a send that is WAITING (a person's unfinished draft holds it), and what the daemon does about it.
// MEASURED on 0.1.22 (2026-11-23, workspaces-xquh) and 0.1.23 (2026-12-12): the core drops a waiting send when its client disconnects, so a caller's timeout used to lose a
// send the adapter then called "queued: it will arrive". The daemon now keeps the connection open past the caller's timeout for a bounded time
// (adapters/hc-held-sends.ts). The rows pin: the premise (version-pinned), the hold and its reconciliation, the cap, the concurrent bound, and a
// daemon that really dies. A herdr-core that changes this fails the PIN row until the measurements are repeated.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HcClient, HcOutcomeUnknownError } from "../src/adapters/hc-client.js";
import { HcAttach, type HcAttachment } from "../src/adapters/hc-attach.js";
import { hcTerminalName } from "../src/adapters/hc-seat.js";
import { HcInput } from "../src/adapters/hc-input.js";
import { HcDelivery, isBlindRetrySafe, type HcDeliveryOutcome, type HcPendingSend } from "../src/adapters/hc-delivery.js";
import { HC_HELD_SEND_MEASURED_VERSIONS, HeldSends } from "../src/adapters/hc-held-sends.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { HC, PrivateCore, until } from "./hc-private-core.js";
import { PRIVATE_CORE_CONFIG } from "./helpers/hc-scratch.js";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";

const here = dirname(fileURLToPath(import.meta.url));
const OWNER = join(here, "fixtures", "hc-held-send-owner.mts");

/** A program on a pty. It echoes what it is typed (so a token is on the screen), logs every chunk of stdin as hex, and
 *  with `turns` reports idle, then working and done for each Enter, so the core's turn counter moves. Bracketed paste on.
 *  `slash`: a line that starts with `/` is a command the program runs and clears the screen for, with no turn and no echo
 *  (what a TUI does for its own commands); the core's record afterwards is the one of a send that never arrived.
 *  `marker`: the end of a paste writes a file, so a test can restart the core in the 200 ms before the Enter.
 *  `busy`: reports `working` from the start and never leaves it (a seat in the middle of a turn).
 *  `noecho`: the program draws nothing for what it is typed or pasted (a paste leaves the screen byte-identical).
 *  `collapse`: a paste is shown as a placeholder, not its text (a composer that folds a large paste), so the token is not rendered. */
const STUB = `
import os, sys, time, tty
mode, log_path = sys.argv[1], sys.argv[2]
marker = sys.argv[3] if len(sys.argv) > 3 else None
tty.setraw(0)
busy = "busy" in mode.split(",")
turns = "turns" in mode.split(",") or busy
slash = "slash" in mode.split(",")
collapse = "collapse" in mode.split(",")
noecho = "noecho" in mode.split(",")
buf = b""
os.write(1, b"\\x1b[?2004h")
if turns:
    os.write(1, b"\\x1b]7501;state=" + (b"working" if busy else b"idle") + b":app=stub\\x1b\\\\")
os.write(1, b"READY\\r\\n")
log = open(log_path, "ab", buffering=0)
while True:
    try:
        b = os.read(0, 65536)
    except InterruptedError:
        continue
    if not b:
        break
    log.write(b.hex().encode() + b"\\n")
    if marker and b"\\x1b[201~" in b:
        open(marker, "w").write("pasted")
    shown = b.replace(b"\\x1b[200~", b"").replace(b"\\x1b[201~", b"").replace(b"\\r", b"\\r\\n")
    if collapse and b"\\x1b[200~" in b:
        shown = b"[Pasted text #1]"
    if noecho:
        shown = b""
    os.write(1, shown)
    buf += b
    if b"\\r" in b:
        line = buf.replace(b"\\x1b[200~", b"").replace(b"\\x1b[201~", b"").replace(b"\\r", b"")
        buf = b""
        if slash and line.startswith(b"/"):
            os.write(1, b"\\x1b[2J\\x1b[HREADY\\r\\n")
            continue
    if turns and b"\\r" in b:
        os.write(1, b"\\x1b]7501;state=working:app=stub\\x1b\\\\")
        time.sleep(0.3)
        os.write(1, b"\\x1b]7501;state=done:app=stub\\x1b\\\\")
`;

describe.skipIf(!HC)("herdr-core's waiting sends and the daemon's held connection (version-pinned)", () => {
  const core = new PrivateCore("hld");
  const attach = new HcAttach(core.socketPath);
  let stubPath: string;
  let n = 0;

  beforeAll(() => {
    expect(core.configPath.startsWith(`${core.root}/`)).toBe(true);                    // the core's own config, never the host's
    expect(readFileSync(core.configPath, "utf8")).toBe(PRIVATE_CORE_CONFIG);
    core.start();
    mkdirSync(join(core.root, "w"), { recursive: true });
    stubPath = join(core.root, "w", "stub.py");
    writeFileSync(stubPath, STUB);
  });
  afterAll(() => { core.stop(); });

  interface Seat { seat: string; address: string; stdin: () => string }

  async function launch(mode: string): Promise<Seat> {
    const seat = `hld${String(++n)}@rig`;
    const address = hcTerminalName(seat);
    const log = join(core.root, "w", `${address}.stdin`);
    writeFileSync(log, "");
    const marker = join(core.root, "w", `${address}.marker`);
    await core.client.call("terminal.run", { argv: ["python3", "-I", stubPath, mode, log, marker], name: address, labels: { "openrig.seat": seat }, no_parent: true, no_notify: true, outlive_parent: true });
    await until(async () => (await core.client.call<{ text: string }>("terminal.read", { terminal: address })).text, (t) => t.includes("READY"), "the stub's first paint");
    return { seat, address, stdin: () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((hex) => Buffer.from(hex, "hex").toString("latin1")).join("") };
  }

  /** A person at the keyboard: one key every 400 ms, so the core's quiet pause never opens until `stop`. */
  async function person(address: string): Promise<{ stop: () => Promise<void> }> {
    const viewer: HcAttachment = await attach.open({ terminal: address, cols: 200, rows: 120 }, { onData: () => { return; }, onEnd: () => { return; } });
    viewer.write("p");
    const timer = setInterval(() => { try { viewer.write("p"); } catch { /* the viewer ended */ } }, 400);
    return { stop: async () => { clearInterval(timer); await viewer.detach().catch(() => undefined); } };
  }

  const deliveryWith = (heldSends: HeldSends, timeoutMs: number) => new HcDelivery(core.client, new HcInput(core.client, attach, { deliveryTimeoutMs: timeoutMs, heldSends }), { clock: systemClock });
  const pending = (outcome: HcDeliveryOutcome): HcPendingSend => {
    if (outcome.state !== "waiting" && outcome.state !== "unknown") throw new Error(`expected a pending outcome, got ${JSON.stringify(outcome).slice(0, 200)}`);
    return outcome.pending;
  };
  const texts = (s: string, needle: string) => s.split(needle).length - 1;

  it("PIN: the premise below was measured on these herdr-core versions; on any other, repeat the three measurements before trusting it", async () => {
    const version = (await core.client.hello()).version;      // the RUNNING core's own word, not the binary on PATH
    expect(HC_HELD_SEND_MEASURED_VERSIONS, `the core is ${version}: re-measure (this file's rows 2-6) and add it to HC_HELD_SEND_MEASURED_VERSIONS in adapters/hc-held-sends.ts`).toContain(version);
  });

  it("PREMISE (measured versions): a waiting send whose client has gone is dropped by the core: the text never arrives, though the person stops", async () => {
    const stub = await launch("plain");
    const typing = await person(stub.address);
    const unheld = new HcClient(core.socketPath);   // no hold: the caller's timeout closes the connection
    await expect(unheld.call("terminal.send", { terminal: stub.address, text: "dropped <tok-d>" }, { timeoutMs: 1_500 })).rejects.toBeInstanceOf(HcOutcomeUnknownError);
    await typing.stop();
    await new Promise((resolve) => setTimeout(resolve, 9_000));     // the quiet pause is ~3 s: ample
    expect(stub.stdin()).not.toContain("dropped");
  }, 60_000);

  it("a caller's timeout while a person types: the daemon HOLDS the connection, says so (held_by_core), and the core's answer then settles it delivered", async () => {
    const stub = await launch("turns");
    const typing = await person(stub.address);
    const held = new HeldSends(systemClock, nodeMonotonicClock);
    const d = deliveryWith(held, 1_500);
    const first = await d.deliver(stub.seat, "hold me <tok-h>", { token: "tok-h" });
    expect(first).toMatchObject({ state: "waiting", cause: "held_by_core" });
    expect(first.state === "waiting" && first.message).toMatch(/holding the connection/);
    expect(first.state === "waiting" && first.message).not.toMatch(/will arrive/);
    expect(held.state(must(pending(first).heldId)).kind).toBe("open");
    expect(stub.stdin()).not.toContain("hold me");                     // still waiting for the person
    await typing.stop();
    const settled = await until(() => d.verify(pending(first)), (o) => o.state !== "waiting", "the core's answer", 25_000);
    expect(settled).toMatchObject({ state: "delivered", evidence: "reply" });
    expect(held.state(must(pending(first).heldId)).kind).toBe("ended");
    expect(texts(stub.stdin(), "hold me <tok-h>")).toBe(1);            // typed once
    expect(texts(stub.stdin(), "\r")).toBe(1);                         // submitted once
  }, 60_000 * MAX_LOAD_SCALE);

  it("the cap: a hold that outlasts it ends as `cap`, the record RETRACTS to held_send_lost (never \"will arrive\"), and nothing is typed or resent later", async () => {
    const stub = await launch("turns");
    const typing = await person(stub.address);
    const held = new HeldSends(systemClock, nodeMonotonicClock, 1_500);                       // a 1.5 s cap, for the test
    const d = deliveryWith(held, 1_000);
    const first = await d.deliver(stub.seat, "cap me <tok-c>", { token: "tok-c" });
    expect(first).toMatchObject({ state: "waiting", cause: "held_by_core" });
    const lost = await until(() => d.verify(pending(first)), (o) => !(o.state === "waiting" && o.cause === "held_by_core"), "the cap", 15_000);
    expect(lost).toMatchObject({ state: "waiting", cause: "held_send_lost" });
    expect(lost.state === "waiting" && lost.message).not.toMatch(/will arrive|It will/);
    expect(lost.state === "waiting" && lost.message).toMatch(/0\.1\.22/);
    expect(isBlindRetrySafe(lost)).toBe(false);                        // at-most-once: a person looks, nobody resends blind
    expect(held.state(must(pending(first).heldId))).toMatchObject({ kind: "ended", end: { kind: "cap" } });
    await typing.stop();
    await new Promise((resolve) => setTimeout(resolve, 8_000));
    expect(stub.stdin()).not.toContain("cap me");                      // the core dropped it with the connection
  }, 60_000 * MAX_LOAD_SCALE);

  it("the concurrent bound: a send that finds the bound of holds reached is not held, and is recorded as lost at once", async () => {
    const a = await launch("turns");
    const b = await launch("turns");
    const typingA = await person(a.address);
    const typingB = await person(b.address);
    const held = new HeldSends(systemClock, nodeMonotonicClock, 30_000, 1);
    const d = deliveryWith(held, 1_000);
    const first = await d.deliver(a.seat, "first <tok-1>", { token: "tok-1" });
    expect(first).toMatchObject({ state: "waiting", cause: "held_by_core" });
    const second = await d.deliver(b.seat, "second <tok-2>", { token: "tok-2" });
    expect(second).toMatchObject({ state: "waiting", cause: "held_send_lost" });
    expect(pending(second).heldLost).toMatch(/not_held/);
    expect(pending(second).heldId).toBeUndefined();
    expect(isBlindRetrySafe(second)).toBe(false);
    await typingA.stop();
    await typingB.stop();
    await until(() => d.verify(pending(first)), (o) => o.state !== "waiting", "the first send's answer", 25_000);
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    expect(a.stdin()).toContain("first");
    expect(b.stdin()).not.toContain("second");
  }, 90_000 * MAX_LOAD_SCALE);

  it("a daemon that really dies: its connection closes, the core drops the send, a later verify says lost, and nothing delivers or resends it", async () => {
    const stub = await launch("turns");
    const typing = await person(stub.address);
    const owner = spawn(process.execPath, ["--import", "tsx", OWNER, core.socketPath, stub.seat, "tok-k"], { cwd: here, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    try {
      const line = await new Promise<string>((resolve, reject) => {
        let out = "";
        const timer = setTimeout(() => { reject(new Error(`the stand-in daemon said nothing: ${out}`)); }, 30_000);
        owner.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); const m = /PENDING (.*)\n/.exec(out); if (m) { clearTimeout(timer); resolve(must(m[1])); } });
        owner.on("exit", () => { clearTimeout(timer); reject(new Error(`the stand-in daemon exited early: ${out}`)); });
      });
      const said = JSON.parse(line) as { state: string; pending: HcPendingSend };
      expect(said.state).toBe("waiting");
      expect(typeof said.pending.heldId).toBe("string");
      owner.kill("SIGKILL");                                           // the daemon dies while its send waits
      await new Promise((resolve) => owner.once("exit", resolve));
      await typing.stop();
      await new Promise((resolve) => setTimeout(resolve, 8_000));
      expect(stub.stdin()).not.toContain("owner text");                // measured on 0.1.22: nothing delivers it once its client is gone
      const verdict = await deliveryWith(new HeldSends(systemClock, nodeMonotonicClock), 5_000).verify(said.pending);   // another process: it has no record of that hold
      expect(verdict).toMatchObject({ state: "waiting", cause: "held_send_lost" });
      expect(isBlindRetrySafe(verdict)).toBe(false);                   // never delivered, never blindly resent
      expect(verdict.state === "waiting" && verdict.message).not.toMatch(/will arrive|It will/);
      expect(stub.stdin()).not.toContain("owner text");
    } finally {
      if (owner.exitCode === null) owner.kill("SIGKILL");
    }
  }, 90_000 * MAX_LOAD_SCALE);
});
