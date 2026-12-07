// OPR.0.4.6.MH1 rev1-r1 B (fixback) — the `rig host select` COMMAND
// itself: registry validation, the one daemon write, the structured
// unknown-id error (persisting nothing), select-local, and the
// daemon-down surface. The read helpers are covered in
// host-selection.test.ts; these pin the verb's write+validation path
// (FR-1 ACs) as regressions.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Command } from "commander";
import { hostCommand } from "../src/commands/host.js";
import { addHostEntry } from "../src/host-registry.js";
import { setOffCommands, closesCleanly } from "../../daemon/test/helpers/shell-argv.js";

describe("rig host select (OPR.0.4.6.MH1 FR-1 command path)", () => {
  let dir: string;
  let savedEnv: Record<string, string | undefined>;
  let server: http.Server;
  let port: number;
  let writes: Array<{ method: string; url: string; body: string }>;
  let refusal = false;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hostselect-"));
    savedEnv = {};
    for (const k of ["OPENRIG_HOME", "RIGGED_HOME", "OPENRIG_URL", "RIGGED_URL", "OPENRIG_HOST_SELECTED"]) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.OPENRIG_HOME = dir;

    writes = [];
    refusal = false;
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        writes.push({ method: req.method ?? "", url: req.url ?? "", body });
        res.writeHead(refusal ? 403 : 200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(refusal ? { error: "outside_tailnet", what_to_do: "Connect the violet observatory." } : { ok: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
    process.env.OPENRIG_URL = `http://127.0.0.1:${port}`;
  });

  afterEach(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  async function capture(fn: () => Promise<unknown>): Promise<{ out: string[]; err: string[]; exitCode: number | undefined }> {
    const out: string[] = []; const err: string[] = [];
      const ol = console.log; const oe = console.error; const oc = process.exitCode;
      process.exitCode = undefined;
      console.log = (...a: unknown[]) => out.push(a.join(" "));
      console.error = (...a: unknown[]) => err.push(a.join(" "));
      try { await fn(); } finally { console.log = ol; console.error = oe; }
      const exitCode = process.exitCode as number | undefined;
      process.exitCode = oc;
      return { out, err, exitCode };
  }

  function run(argv: string[]) {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(hostCommand());
    return prog.parseAsync(["node", "rig", "host", ...argv]);
  }

  function seedRegistry() {
    expect(addHostEntry({ id: "vps-a", transport: "http", url: "http://vps-a:7433" }).ok).toBe(true);
  }

  it.each([
    ["select", ["select", "local"]],
    ["rename", ["rename", "test host"]],
  ])("%s keeps refusal guidance in human output", async (_name, args) => {
    refusal = true;
    const result = await capture(() => run(args));
    expect(result.exitCode).toBe(1);
    expect(result.err.join("\n")).toContain("Connect the violet observatory.");
  });

  it.each([
    ["select", ["select", "local"]],
    ["rename", ["rename", "test host"]],
  ])("%s keeps refusal guidance in JSON output", async (_name, args) => {
    refusal = true;
    const result = await capture(() => run([...args, "--json"]));
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.out.join("\n"))).toMatchObject({ error: "outside_tailnet", what_to_do: "Connect the violet observatory." });
  });

  it.each([false, true])("host doctor keeps daemon guidance (json=%s)", async (json) => {
    seedRegistry();
    const program = new Command();
    program.exitOverride();
    program.addCommand(hostCommand({ run: () => Promise.reject(new Error("unexpected SSH")), httpGet: () => Promise.resolve({ status: 403, body: JSON.stringify({ error: "outside_tailnet", what_to_do: "Connect the violet observatory." }) }), tcpProbe: () => Promise.resolve("closed") }));
    const result = await capture(() => program.parseAsync(["node", "rig", "host", "doctor", "vps-a", ...(json ? ["--json"] : [])]));
    expect(result.exitCode).toBe(1);
    if (json) {
      const body = JSON.parse(result.out.join("\n")) as { ok?: unknown; error?: unknown; what_to_do?: unknown; rows?: unknown };
      expect(body).toMatchObject({
        ok: false,
        error: "outside_tailnet",
        what_to_do: "Connect the violet observatory.",
      });
      expect(body.rows).toEqual(expect.arrayContaining([expect.objectContaining({ fix: "Connect the violet observatory." })]));
      expect(result.err.join("\n")).toContain("what to do: Connect the violet observatory.");
    } else expect(result.out.join("\n")).toContain("Connect the violet observatory.");
  });

  it("selects a registered id: validates against the registry, then ONE daemon config write", async () => {
    seedRegistry();
    const { out, exitCode } = await capture(() => run(["select", "vps-a"]));
    expect(exitCode).toBeUndefined();
    expect(writes).toHaveLength(1);
    expect(writes[0]!.method).toBe("POST");
    expect(writes[0]!.url).toBe("/api/config/host.selected");
    expect(JSON.parse(writes[0]!.body)).toEqual({ value: "vps-a" });
    expect(out.join("\n")).toContain("Selected host: vps-a");
  });

  it("select <unknown> is a structured error naming the registered ids — and persists NOTHING", async () => {
    seedRegistry();
    const { err, exitCode } = await capture(() => run(["select", "nope"]));
    expect(exitCode).toBe(1);
    const errStr = err.join("\n");
    expect(errStr).toContain("cannot select 'nope'");
    expect(errStr).toContain("vps-a");
    // OF-288: the add command is set off; "(or select 'local')" after it is not pasted with it.
    expect(setOffCommands(errStr)).toEqual(["rig host add --id nope --transport <ssh|http> ..."]);
    expect(closesCleanly(errStr, setOffCommands(errStr)[0]!)).toBe(true);
    expect(writes).toHaveLength(0);
  });

  it("select with no registry at all fails loud and teaches the add path — no write", async () => {
    const { err, exitCode } = await capture(() => run(["select", "vps-a"]));
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("no hosts registered");
    expect(writes).toHaveLength(0);
  });

  it("select local is always legal (no registry needed) and writes 'local' through the same path", async () => {
    const { out, exitCode } = await capture(() => run(["select", "local"]));
    expect(exitCode).toBeUndefined();
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0]!.body)).toEqual({ value: "local" });
    expect(out.join("\n")).toContain("local (this host)");
  });

  it("daemon down surfaces the connection error (the PRD-named trade), exit 1", async () => {
    seedRegistry();
    // Point at the fixture server's port AFTER closing it: guaranteed dead.
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const { err, exitCode } = await capture(() => run(["select", "vps-a"]));
    expect(exitCode).toBe(1);
    expect(err.join("\n").length).toBeGreaterThan(0);
  });
});
