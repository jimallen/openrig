import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HC_GENERATION, HcClient, HcError, HcOutcomeUnknownError, HcUnavailableError, hcCoreIdentityFile, notThisInstanceCore, readThisInstanceCore, resolveHcSocket } from "../src/adapters/hc-client.js";

type Handler = (method: string, params: Record<string, unknown>, id: number, socket: Socket) => void;

const HELLO = { generation: HC_GENERATION, version: "0.1.16", core: { id: "c", name: "n" }, framed: false, methods: [], features: [] };
const scratch: { dir: string; server: Server }[] = [];

function reply(socket: Socket, id: number, result: unknown): void {
  socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

/** A fake core on a private socket: answers hello, then hands every other method to `handler`. */
async function fakeCore(handler: Handler, hello: unknown = HELLO): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "hc-client-"));
  const path = join(dir, "c.sock");
  const server = createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("error", () => { return; });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const message = JSON.parse(buffer.slice(0, end)) as { id: number; method: string; params: Record<string, unknown> };
        buffer = buffer.slice(end + 1);
        if (message.method === "hello") reply(socket, message.id, hello);
        else handler(message.method, message.params, message.id, socket);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  scratch.push({ dir, server });
  return path;
}

afterEach(async () => {
  for (const { dir, server } of scratch.splice(0)) {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveHcSocket", () => {
  it("prefers HC_SOCKET", () => {
    expect(resolveHcSocket({ HC_SOCKET: "/x.sock", XDG_RUNTIME_DIR: "/run" }, "/h")).toBe("/x.sock");
  });
  it("uses the runtime dir and the session on Linux", () => {
    expect(resolveHcSocket({ XDG_RUNTIME_DIR: "/run/user/1", HC_SESSION: "s" }, "/h")).toBe("/run/user/1/herdr-core/s.sock");
  });
  it("uses the state dir without a runtime dir, as macOS has", () => {
    expect(resolveHcSocket({}, "/h")).toBe("/h/.local/state/herdr-core/default/default.sock");
  });
  // OF-199: a daemon with no named location joined the account's real core, because the home came from os.homedir() (the passwd
  // entry), not from the env. The env names the location, or there is no socket to talk to.
  it("takes the home from the env's HOME", () => {
    expect(resolveHcSocket({ HOME: "/envhome" })).toBe("/envhome/.local/state/herdr-core/default/default.sock");
  });
  it("takes XDG_STATE_HOME as the location without a HOME", () => {
    expect(resolveHcSocket({ XDG_STATE_HOME: "/st" })).toBe("/st/herdr-core/default/default.sock");
  });
  it("refuses to resolve a socket when the env names no location, instead of asking the passwd entry for the account's home", () => {
    const refusal = (env: NodeJS.ProcessEnv) => { try { resolveHcSocket(env); return null; } catch (e) { return e; } };
    for (const env of [{}, { HOME: "" }, { PATH: "/usr/bin" }]) {
      const error = refusal(env);
      expect(error, JSON.stringify(env)).toBeInstanceOf(HcUnavailableError);
      expect(String((error as Error).message)).toMatch(/HOME/);
    }
  });
});

// workspaces-o9o.165: the core this instance's state dir names. Ids are built at runtime; files are injected, never a real state dir.
describe("this instance's core (core.json in the state dir)", () => {
  const ID = "ab".repeat(16);
  const OTHER = "cd".repeat(16);
  const enoent = (): never => { throw Object.assign(new Error("no such file"), { code: "ENOENT" }); };

  it("lives at <state dir>/herdr-core/<session>/core.json: XDG_STATE_HOME first, else HOME/.local/state; session default", () => {
    expect(hcCoreIdentityFile({ XDG_STATE_HOME: "/x/s", HOME: "/x/h", HC_SESSION: "p1" })).toBe("/x/s/herdr-core/p1/core.json");
    expect(hcCoreIdentityFile({ HOME: "/x/h" })).toBe("/x/h/.local/state/herdr-core/default/core.json");
    expect(hcCoreIdentityFile({ XDG_STATE_HOME: "", HOME: "" })).toBeNull();
  });

  it("reads the id, and a missing file or no state dir names none", () => {
    expect(readThisInstanceCore({ HOME: "/x/h" }, undefined, () => JSON.stringify({ id: ID, name: "n", machine_id: OTHER })))
      .toEqual({ kind: "id", id: ID, file: "/x/h/.local/state/herdr-core/default/core.json" });
    expect(readThisInstanceCore({ HOME: "/x/h" }, undefined, enoent)).toEqual({ kind: "none", file: "/x/h/.local/state/herdr-core/default/core.json" });
    expect(readThisInstanceCore({}, undefined, () => { throw new Error("must not be read"); })).toEqual({ kind: "none", file: null });
  });

  it("anything else is unreadable: another read error, not JSON, no id, or an id that is not one", () => {
    const denied = (): never => { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); };
    for (const [read, detail] of [
      [denied, "permission denied"], [() => "{", "not JSON"], [() => "null", "no core id in it"],
      [() => JSON.stringify({ name: "n" }), "no core id in it"], [() => JSON.stringify({ id: 7 }), "no core id in it"],
      [() => JSON.stringify({ id: "../core" }), "no core id in it"],
    ] as const) {
      expect(readThisInstanceCore({ HOME: "/x/h" }, undefined, read)).toMatchObject({ kind: "unreadable", detail });
    }
  });

  // verify-sec review of o9o.165 (F2, F3): the file is read like a credential file. lstat first: only a missing path is none;
  // a link (even a dangling one) or anything not a regular file is unreadable, and a FIFO must not block the read.
  describe("read from the real file system", () => {
    const roots: string[] = [];
    afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
    const stateDir = (): { env: NodeJS.ProcessEnv; dir: string; file: string } => {
      const root = mkdtempSync(join(tmpdir(), "o9o165-"));
      roots.push(root);
      const dir = join(root, "herdr-core", "default");
      mkdirSync(dir, { recursive: true });
      return { env: { XDG_STATE_HOME: root }, dir, file: join(dir, "core.json") };
    };

    it("a regular file gives its id, and a missing one names none", () => {
      const { env, file } = stateDir();
      expect(readThisInstanceCore(env)).toEqual({ kind: "none", file });
      writeFileSync(file, JSON.stringify({ id: ID, name: "n" }));
      expect(readThisInstanceCore(env)).toEqual({ kind: "id", id: ID, file });
    });

    it("a dangling symbolic link is unreadable, not none", () => {
      const { env, dir, file } = stateDir();
      symlinkSync(join(dir, "gone.json"), file);
      expect(readThisInstanceCore(env)).toMatchObject({ kind: "unreadable", file });
    });

    it("a symbolic link to a valid file, a directory and an oversized file are unreadable", () => {
      const a = stateDir();
      writeFileSync(join(a.dir, "real.json"), JSON.stringify({ id: ID }));
      symlinkSync(join(a.dir, "real.json"), a.file);
      expect(readThisInstanceCore(a.env)).toMatchObject({ kind: "unreadable" });
      const b = stateDir();
      mkdirSync(b.file);
      expect(readThisInstanceCore(b.env)).toMatchObject({ kind: "unreadable" });
      const c = stateDir();
      writeFileSync(c.file, JSON.stringify({ id: ID, pad: "x".repeat(70_000) }));
      expect(readThisInstanceCore(c.env)).toMatchObject({ kind: "unreadable" });
    });

    it("a FIFO is unreadable and the read does not block (run in a child with a 10 s limit)", () => {
      const { env, file } = stateDir();
      expect(spawnSync("mkfifo", [file]).status).toBe(0);
      const module = new URL("../src/adapters/hc-client.ts", import.meta.url).href;
      const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval",
        `import { readThisInstanceCore } from ${JSON.stringify(module)}; console.log(JSON.stringify(readThisInstanceCore(${JSON.stringify(env)})));`],
        { encoding: "utf8", timeout: 10_000 });
      expect(child.signal, "the read blocked on the FIFO").toBeNull();
      expect(JSON.parse(child.stdout.trim())).toMatchObject({ kind: "unreadable", file });
    });
  });

  it("refuses a core whose id is not the one named, naming both and the file; joins a match or when none is named", () => {
    const file = "/x/h/.local/state/herdr-core/default/core.json";
    const why = notThisInstanceCore({ kind: "id", id: ID, file }, OTHER);
    expect(why).toContain(ID);
    expect(why).toContain(OTHER);
    expect(why).toContain(file);
    expect(notThisInstanceCore({ kind: "id", id: ID, file }, ID)).toBeNull();
    expect(notThisInstanceCore({ kind: "none", file }, OTHER)).toBeNull();
    expect(notThisInstanceCore({ kind: "unreadable", file, detail: "not JSON" }, ID)).toContain(file);
  });
});

describe("HcClient", () => {
  it("returns the result of a call", async () => {
    const path = await fakeCore((method, params, id, socket) => { reply(socket, id, { method, params }); });
    await expect(new HcClient(path).call("terminal.get", { terminal: "t1" })).resolves.toEqual({ method: "terminal.get", params: { terminal: "t1" } });
  });

  it("reads a reply split across chunks and skips notifications", async () => {
    const path = await fakeCore((_m, _p, id, socket) => {
      const line = `${JSON.stringify({ jsonrpc: "2.0", id, result: "whole" })}\n`;
      socket.write(`${JSON.stringify({ method: "heartbeat", params: { seq: 1 } })}\n`);
      socket.write(line.slice(0, 7));
      setTimeout(() => socket.write(line.slice(7)), 5);
    });
    await expect(new HcClient(path).call("x")).resolves.toBe("whole");
  });

  it("keeps a refusal's kind and hint", async () => {
    const path = await fakeCore((_m, _p, id, socket) => {
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "gone", data: { kind: "not_found", hint: "h" } } })}\n`);
    });
    const err = await new HcClient(path).call("terminal.get").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HcError);
    expect(err).toMatchObject({ kind: "not_found", hint: "h" });
  });

  it("reads a missing socket as unavailable, never as a refusal", async () => {
    const err = await new HcClient("/nonexistent/hc.sock").call("terminal.get").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HcUnavailableError);
  });

  it("reads a core that dies before hello answers as unavailable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hc-client-"));
    const path = join(dir, "c.sock");
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(path, resolve));
    scratch.push({ dir, server });
    const err = await new HcClient(path).call("terminal.send").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HcUnavailableError);
  });

  it("reads a connection lost after the request as outcome unknown", async () => {
    const path = await fakeCore((_m, _p, _id, socket) => socket.destroy());
    const err = await new HcClient(path).call("terminal.send").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HcOutcomeUnknownError);
    expect(err).toMatchObject({ method: "terminal.send" });
  });

  it("reads a timeout after the request as outcome unknown", async () => {
    const path = await fakeCore(() => { return; });
    const err = await new HcClient(path).call("terminal.send", {}, { timeoutMs: 20 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HcOutcomeUnknownError);
  });

  it("refuses a core on another generation", async () => {
    const path = await fakeCore(() => { return; }, { ...HELLO, generation: HC_GENERATION + 1 });
    const err = await new HcClient(path).hello().catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "unsupported_generation", message: "core speaks generation 2, this build 1" });
  });

  it("refuses a response without a numeric generation", async () => {
    const path = await fakeCore(() => { return; }, { ...HELLO, generation: null });
    const err = await new HcClient(path).hello().catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "unsupported_generation", message: "core did not report a numeric generation, this build 1" });
  });
});

// A unit row that always runs for the launch-block lifecycle (security review, mutant M10: removing the clear survived because its only
// pin, hc-launch-refusal.real.test.ts, skips without both hc builds). `rig health` shows the block until a launch succeeds.
describe("HcClient launch block", () => {
  const refuseOrRun = (fail: { run: boolean }) => (method: string, _p: Record<string, unknown>, id: number, socket: Socket) => {
    if (method === "terminal.run" && fail.run) {
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "no holder", data: { kind: "unavailable" } } })}\n`);
    } else reply(socket, id, { ok: true });
  };

  it("is read as null until a launch is refused, then as the noted message", async () => {
    const path = await fakeCore(refuseOrRun({ run: false }));
    const client = new HcClient(path);
    expect(client.launchBlockedBecause).toBeNull();
    client.noteLaunchBlocked("the core has no holder");
    expect(client.launchBlockedBecause).toBe("the core has no holder");
  });

  it("is cleared by the next terminal.run that succeeds, and by nothing else", async () => {
    const path = await fakeCore(refuseOrRun({ run: false }));
    const client = new HcClient(path);
    client.noteLaunchBlocked("the core has no holder");
    await client.call("terminal.get", { terminal: "t1" });
    await client.call("terminal.list", {});
    expect(client.launchBlockedBecause, "reads do not clear it").toBe("the core has no holder");
    await client.call("terminal.run", { argv: ["sh"] });
    expect(client.launchBlockedBecause, "a launch that succeeded does").toBeNull();
  });

  it("is kept when the launch itself fails", async () => {
    const fail = { run: true };
    const path = await fakeCore(refuseOrRun(fail));
    const client = new HcClient(path);
    client.noteLaunchBlocked("the core has no holder");
    await expect(client.call("terminal.run", { argv: ["sh"] })).rejects.toBeInstanceOf(HcError);
    expect(client.launchBlockedBecause).toBe("the core has no holder");
  });
});
