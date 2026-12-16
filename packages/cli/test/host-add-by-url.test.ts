// workspaces-06u5 decision D4 (Jim, 2026-12-03: "Trust the tailnet"): a host is added by its URL alone. `rig host pair` and
// its token file are gone (this file was host-pair.test.ts; its pairing rows went with the verb), `rig host add` takes no bearer
// pointer, and a registry written before the change, with bearer_env / bearer_file on an entry, still loads with them dropped.
// The `rig host ls` rows from the old file stay here.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Command } from "commander";
import { hostCommand, type DoctorDeps } from "../src/commands/host.js";
import { addHostEntry, loadHostRegistry } from "../src/host-registry.js";
import { must } from "./helpers/must.js";

describe("rig host: added by URL alone (workspaces-06u5 D4)", () => {
  let dir: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-add-url-"));
    savedHome = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = dir;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env["OPENRIG_HOME"];
    else process.env["OPENRIG_HOME"] = savedHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function capture(fn: () => Promise<unknown>): Promise<{ out: string[]; err: string[]; exitCode: number | undefined; thrown: unknown }> {
    const out: string[] = []; const err: string[] = [];
    const ol = console.log; const oe = console.error; const oc = process.exitCode;
    process.exitCode = undefined;
    console.log = (...a: unknown[]) => out.push(a.join(" "));
    console.error = (...a: unknown[]) => err.push(a.join(" "));
    let thrown: unknown;
    try { await fn(); } catch (e) { thrown = e; } finally { console.log = ol; console.error = oe; }
    const exitCode = process.exitCode as number | undefined;
    process.exitCode = oc;
    return { out, err, exitCode, thrown };
  }

  const deps: DoctorDeps = {
    run: () => Promise.reject(new Error("no cross-host command is run by these rows")),
    httpGet: () => Promise.reject(new Error("no HTTP call is made by these rows")),
    tcpProbe: () => Promise.resolve("open" as const),
  };

  function run(argv: string[]) {
    const prog = new Command();
    prog.exitOverride();
    prog.configureOutput({ writeErr: (s) => { console.error(s); }, writeOut: (s) => { console.log(s); } });
    prog.addCommand(hostCommand(deps));
    // exitOverride is not inherited by a command added with addCommand: set it on every command, so a refusal throws here.
    const override = (c: Command): void => { c.exitOverride(); c.configureOutput({ writeErr: (t) => { console.error(t); }, writeOut: (t) => { console.log(t); } }); c.commands.forEach(override); };
    override(prog);
    return prog.parseAsync(["node", "rig", "host", ...argv]);
  }

  const registry = () => path.join(dir, "hosts.yaml");

  it("there is no pair verb any more", () => {
    const names = hostCommand(deps).commands.map((c) => c.name());
    expect(names).toContain("add");
    expect(names).not.toContain("pair");
  });

  it("the empty-ls hint teaches adding a host by its URL, and never pairing", async () => {
    const { out } = await capture(() => run(["list"]));
    const text = out.join("\n");
    expect(text).toContain("rig host add --id <id> --transport http --url <url>");
    expect(text).not.toMatch(/pair/i);
  });

  it("add takes the URL alone and writes no bearer pointer", async () => {
    const res = await capture(() => run(["add", "--id", "vps-a", "--transport", "http", "--url", "http://vps-a:7433"]));
    expect(res.thrown).toBeUndefined();
    expect(res.exitCode).toBeUndefined();
    const written = fs.readFileSync(registry(), "utf8");
    expect(written).toContain("http://vps-a:7433");
    expect(written).not.toMatch(/bearer/);
  });

  it("stores the raw URL for transport but redacts host add/list JSON", async () => {
    const raw = "https://alice:synthetic-secret@host.invalid:7433/path";
    const added = await capture(() => run(["add", "--id", "edge", "--transport", "http", "--url", raw, "--json"]));
    expect(added.out.join("\n")).not.toContain("synthetic-secret");
    expect(fs.readFileSync(registry(), "utf8")).toContain("synthetic-secret");
    const listed = await capture(() => run(["list", "--json"]));
    expect(listed.out.join("\n")).not.toContain("synthetic-secret");
    expect((JSON.parse(listed.out.join("\n")) as { url: string }[])[0]?.url).toBe("https://host.invalid:7433/path");
  });

  it.each(["--bearer-env", "--bearer-file"])("add no longer accepts %s: commander refuses it and nothing is written", async (flag) => {
    const res = await capture(() => run(["add", "--id", "vps-a", "--transport", "http", "--url", "http://vps-a:7433", flag, "X"]));
    expect(String((res.thrown as Error | undefined)?.message ?? "")).toContain(`unknown option '${flag}'`);
    expect(fs.existsSync(registry())).toBe(false);
  });

  it.each(["bearer_env", "bearer_file"])("a new entry naming %s is refused and nothing is written", (key) => {
    const res = addHostEntry({ id: "vps-a", transport: "http", url: "http://vps-a:7433", [key]: "X" }, registry());
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain(`'${key}' is no longer a host field`);
    expect(fs.existsSync(registry())).toBe(false);
  });

  it("a registry written before the change still loads, with its bearer pointers dropped", () => {
    fs.writeFileSync(registry(), [
      "hosts:",
      "  - id: old-env", "    transport: http", "    url: http://old-env:7433", "    bearer_env: OLD_TOKEN_ENV",
      "  - id: old-file", "    transport: http", "    url: http://old-file:7433", "    bearer_file: /nonexistent/old.token",
      "",
    ].join("\n"), { mode: 0o600 });
    const loaded = loadHostRegistry(registry());
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.registry.hosts.map((h) => h.id)).toEqual(["old-env", "old-file"]);
    for (const h of loaded.registry.hosts) {
      expect(Object.keys(h).sort()).toEqual(["id", "transport", "url"]);
    }
  });

  it("an add to an old registry rewrites it without the old pointers", () => {
    fs.writeFileSync(registry(), ["hosts:", "  - id: old-env", "    transport: http", "    url: http://old-env:7433", "    bearer_env: OLD_TOKEN_ENV", ""].join("\n"), { mode: 0o600 });
    const res = addHostEntry({ id: "vps-b", transport: "http", url: "http://vps-b:7433" }, registry());
    expect(res.ok).toBe(true);
    const written = fs.readFileSync(registry(), "utf8");
    expect(written).toContain("old-env");
    expect(written).toContain("vps-b");
    expect(written).not.toMatch(/bearer/);
  });

  it("rig host ls is a working alias of list (PRD FR-3 contract spelling), --json preserved, AUTH shows the tailnet", async () => {
    expect(addHostEntry({ id: "vps-a", transport: "http", url: "http://vps-a:7433" }, registry()).ok).toBe(true);

    const human = await capture(() => run(["ls"]));
    expect(human.exitCode).toBeUndefined();
    const text = human.out.join("\n");
    expect(text).toContain("vps-a");
    expect(text).toMatch(/vps-a.*tailnet/);

    const json = await capture(() => run(["ls", "--json"]));
    expect(json.exitCode).toBeUndefined();
    const rows = JSON.parse(json.out.join("")) as { id: string; selected: boolean; status: string }[];
    expect(rows).toHaveLength(1);
    expect(must(rows[0], "host row").id).toBe("vps-a");
    expect(rows[0]).toHaveProperty("selected");
    expect(rows[0]).toHaveProperty("status");
    expect(rows[0]).not.toHaveProperty("bearer_env");
    expect(rows[0]).not.toHaveProperty("bearer_file");
  }, 20_000);
});
