// workspaces-06u5 (verify-sec re-review R2, CoS ruling 2026-12-04): a Claude seat launched before the daemon became tailnet-only keeps
// OPENRIG_URL=http://127.0.0.1:<port> in its environment. The hook relay is read fresh on every hook, so it resolves that address as the
// CLI does: a loopback OPENRIG_URL on the port of the address this home's daemon recorded (activity-endpoint.json), when that address is
// not loopback, means that daemon. Activity and native acks then reach it with no relaunch.
//
// The process rows run the real relay script as a child against a private loopback listener. The recorded address is written as the
// IPv4-mapped form [::ffff:127.0.0.1], which is not a loopback NAME (the rule's test) but reaches the same private listener, so the
// request's Host header shows which address the relay dialled. Nothing here binds a tailnet address.
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const RELAY = fileURLToPath(new URL("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs", import.meta.url));
const relay = createRequire(import.meta.url)(RELAY) as { resolveEndpoint: (env: Record<string, string | undefined>) => { baseUrl?: string } };
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function home(recorded?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "06u5-relay-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  if (recorded) writeFileSync(join(dir, "activity-endpoint.json"), JSON.stringify({ baseUrl: recorded }), { mode: 0o600 });
  return dir;
}

describe("06u5 R2: the relay resolves a pre-upgrade loopback OPENRIG_URL", () => {
  const OWN = "http://100.64.0.7:7433";

  it.each(["http://127.0.0.1:7433", "http://localhost:7433", "http://[::1]:7433", "http://127.0.0.2:7433", "http://127.0.0.1:7433/"])(
    "%s on the recorded daemon's port means that daemon", (given) => {
      expect(relay.resolveEndpoint({ OPENRIG_HOME: home(OWN), OPENRIG_URL: given })).toEqual({ baseUrl: OWN });
    });

  it("a path on the given address is kept", () => {
    expect(relay.resolveEndpoint({ OPENRIG_HOME: home(OWN), OPENRIG_URL: "http://127.0.0.1:7433/x" })).toEqual({ baseUrl: `${OWN}/x` });
  });

  it("N-a: a loopback address on another port of a tailnet home gives no endpoint, never the recorded one", () => {
    for (const given of ["http://127.0.0.1:7999", "http://localhost:7999", "http://[::1]:7999", "http://127.0.0.2:7999"]) {
      expect(relay.resolveEndpoint({ OPENRIG_HOME: home(OWN), OPENRIG_URL: given }).baseUrl).toBeUndefined();
    }
  });

  it("controls: a loopback recorded address (a test home), no recorded address and a non-loopback address are as given", () => {
    // A test home: its daemon recorded a loopback address, so another loopback spelling is kept as given (not rewritten to the record).
    expect(relay.resolveEndpoint({ OPENRIG_HOME: home("http://127.0.0.1:7433"), OPENRIG_URL: "http://localhost:7433" })).toEqual({ baseUrl: "http://localhost:7433" });
    expect(relay.resolveEndpoint({ OPENRIG_HOME: home(), OPENRIG_URL: "http://127.0.0.1:7433" })).toEqual({ baseUrl: "http://127.0.0.1:7433" });
    expect(relay.resolveEndpoint({ OPENRIG_HOME: home(OWN), OPENRIG_URL: "http://100.64.0.9:7433" })).toEqual({ baseUrl: "http://100.64.0.9:7433" });
  });
});

describe("06u5 R2: a pre-upgrade seat's relay process acks a native delivery at the recorded address", () => {
  async function listener(): Promise<{ server: Server; port: number; seen: { url: string; host: string }[] }> {
    const seen: { url: string; host: string }[] = [];
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        seen.push({ url: req.url ?? "", host: req.headers.host ?? "" });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(req.url === "/api/activity/native-ack" ? { ok: true, acked: ["outbox-1"], block: false } : { ok: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => { resolve(); }));
    cleanups.push(() => server.close());
    return { server, port: (server.address() as { port: number }).port, seen };
  }

  async function runRelay(env: Record<string, string>): Promise<number | null> {
    const child = spawn(process.execPath, [RELAY], {
      env: { PATH: process.env["PATH"] ?? "", HOME: env["OPENRIG_HOME"] ?? "", OPENRIG_RUNTIME: "claude-code", OPENRIG_NODE_ID: "n1", ...env },
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.stdin.end(JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt_id: "p-1", prompt: "hi\n\n[openrig-msg outbox-1:0123456789abcdef01234567]" }));
    return new Promise((resolve) => child.on("close", resolve));
  }

  it("the frozen OPENRIG_URL=http://127.0.0.1:<port> reaches the recorded address, and the native ack goes there", async () => {
    const { port, seen } = await listener();
    const recorded = `http://[::ffff:127.0.0.1]:${String(port)}`;
    await runRelay({ OPENRIG_HOME: home(recorded), OPENRIG_URL: `http://127.0.0.1:${String(port)}` });
    const acks = seen.filter((s) => s.url === "/api/activity/native-ack");
    expect(acks).toHaveLength(1);
    expect(seen.length).toBeGreaterThan(0);
    // The URL parser writes the mapped address as [::ffff:7f00:1]; it is distinct from 127.0.0.1 either way.
    expect(new URL(recorded).host).toBe(`[::ffff:7f00:1]:${String(port)}`);
    expect(seen.map((s) => s.host)).toEqual(seen.map(() => `[::ffff:7f00:1]:${String(port)}`));
  });

  it("N-a: a frozen loopback OPENRIG_URL on another port posts nothing, to it or to the recorded address", async () => {
    const { port, seen } = await listener();
    const other = await listener();
    // The record names this listener by its non-loopback spelling; the env names the other listener's port on loopback.
    await runRelay({ OPENRIG_HOME: home(`http://[::ffff:127.0.0.1]:${String(port)}`), OPENRIG_URL: `http://127.0.0.1:${String(other.port)}` });
    expect(seen).toEqual([]);
    expect(other.seen).toEqual([]);
  });

  it("control: with no recorded address the relay dials OPENRIG_URL as given", async () => {
    const { port, seen } = await listener();
    await runRelay({ OPENRIG_HOME: home(), OPENRIG_URL: `http://127.0.0.1:${String(port)}` });
    expect(seen.filter((s) => s.url === "/api/activity/native-ack")).toHaveLength(1);
    expect(seen.map((s) => s.host)).toEqual(seen.map(() => `127.0.0.1:${String(port)}`));
  });
});
