import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Command } from "commander";
import { hostCommand, doctorLegs, postureCheck, type DoctorDeps, type CheckRow } from "../src/commands/host.js";
import type { HostEntry } from "../src/host-registry.js";
import type { CrossHostResult } from "../src/cross-host-executor.js";
import { must } from "./helpers/must.js";

// OPR.0.4.4.13 FR-1 — rig host add / list. Registry path is steered via
// OPENRIG_HOME so tests never touch the operator's real ~/.openrig.
describe("rig host add/list", () => {
  let dir: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hostcmd-"));
    savedHome = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = dir;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env["OPENRIG_HOME"];
    else process.env["OPENRIG_HOME"] = savedHome;
    fs.rmSync(dir, { recursive: true, force: true });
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

  it("add writes the entry and teaches the doctor next step", async () => {
    const { out, exitCode } = await capture(() => run(["add", "--id", "vps-1", "--transport", "ssh", "--target", "vps-1.tailnet", "--user", "openrig"]));
    expect(exitCode).toBeUndefined();
    expect(out.join("\n")).toContain("Added host 'vps-1' (ssh)");
    expect(out.join("\n")).toContain("rig host doctor vps-1");
  });

  it("add surfaces the loader's own validation error at add-time (an http host with an empty URL)", async () => {
    const { err, exitCode } = await capture(() => run(["add", "--id", "h1", "--transport", "http", "--url", ""]));
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain(".url: required non-empty string");
  });

  // workspaces-06u5: the old "list renders pointers, never a resolved secret" row went with the pointers. A host carries no
  // secret and no pointer now; host-add-by-url.test.ts pins that list shows the URL and the tailnet and no bearer key.

  it("list on an empty registry teaches add", async () => {
    const { out } = await capture(() => run(["list"]));
    expect(out.join("\n")).toContain("rig host add --id");
  });
});

// ---------------------------------------------------------------------------
// OPR.0.4.4.13 FR-1/FR-2 — doctor legs + posture (mocked deps; no network).
// ---------------------------------------------------------------------------
describe("rig host doctor — stepwise distinct errors + three-valued posture", () => {
  // Same OPENRIG_HOME steering as the add/list suite: the doctor-CLI case
  // seeds a registry via `host add` and must NEVER touch the operator's
  // real ~/.openrig (the shared-singleton doctrine).
  let dir: string;
  let savedHome: string | undefined;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hostdoc-"));
    savedHome = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = dir;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env["OPENRIG_HOME"];
    else process.env["OPENRIG_HOME"] = savedHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const sshHost: HostEntry = { id: "vps-1", transport: "ssh", target: "vps-1.tailnet", user: "openrig" };

  const okRun = (stdout: string): CrossHostResult => ({ ok: true, failedStep: "none", stdout, stderr: "", remoteExitCode: 0 });
  const failRun = (): CrossHostResult => ({ ok: false, failedStep: "remote-command-failed", stdout: "", stderr: "not found", remoteExitCode: 127 });

  function depsFromScript(script: (argv: readonly string[]) => CrossHostResult, probe: "open" | "closed" = "closed"): DoctorDeps {
    return {
      run: (_h, argv) => Promise.resolve(script(argv)),
      httpGet: () => Promise.resolve(({ status: 200, body: "ok" })),
      tcpProbe: () => Promise.resolve(probe),
    };
  }

  it("distinct error: SSH unreachable stops at the first leg", async () => {
    const deps = depsFromScript(() => ({ ok: false, failedStep: "ssh-unreachable", sshStderr: "connect refused" }));
    const rows = await doctorLegs(sshHost, deps);
    expect(rows).toHaveLength(1);
    const firstRow = must(rows[0], "transport-reachability row");
    expect(firstRow).toMatchObject({ step: "transport-reachability", status: "fail" });
    expect(firstRow.fix).toContain("ssh");
  });

  it("distinct error: SSH works but rig binary missing", async () => {
    const deps = depsFromScript((argv) => (argv[0] === "true" ? okRun("") : failRun()));
    const rows = await doctorLegs(sshHost, deps);
    expect(must(rows[0], "transport-reachability row").status).toBe("pass");
    const binaryRow = must(rows[1], "remote-rig-binary row");
    expect(binaryRow).toMatchObject({ step: "remote-rig-binary", status: "fail" });
    expect(binaryRow.fix).toContain("npm install -g @openrig/cli");
  });

  it("distinct error: rig installed but daemon down", async () => {
    const deps = depsFromScript((argv) => {
      if (argv[0] === "true") return okRun("");
      if (argv[1] === "--version") return okRun("0.4.4");
      if (argv[1] === "daemon") return okRun("Daemon stopped");
      return okRun("{}");
    });
    const rows = await doctorLegs(sshHost, deps);
    const daemonRow = must(rows[2], "remote-daemon-health row");
    expect(daemonRow).toMatchObject({ step: "remote-daemon-health", status: "fail" });
    expect(daemonRow.fix).toContain("rig daemon start");
    expect(rows).toHaveLength(3); // identity leg not attempted without a daemon
  });

  it("reachable SSH host + unconfirmable daemon status reports health UNKNOWN, never unreachable or confirmed-down", async () => {
    const deps = depsFromScript((argv) => {
      if (argv[0] === "true") return okRun("");
      if (argv[1] === "--version") return okRun("0.4.7");
      if (argv[1] === "daemon") {
        return {
          ok: false,
          failedStep: "remote-daemon-unreachable",
          stdout: "",
          stderr: "Daemon not running",
          remoteExitCode: 1,
        };
      }
      return failRun();
    });

    const rows = await doctorLegs(sshHost, deps);
    expect(rows[0]).toMatchObject({ step: "transport-reachability", status: "pass" });
    expect(rows[1]).toMatchObject({ step: "remote-rig-binary", status: "pass" });
    const daemonRow = must(rows[2], "remote-daemon-health row");
    expect(daemonRow).toMatchObject({ step: "remote-daemon-health", status: "unknown" });
    expect(daemonRow.detail).toContain("could not confirm");
    expect(daemonRow.detail).not.toContain("unreachable");
    expect(daemonRow.fix).not.toContain("rig daemon start");
  });

  it("all legs green when the remote answers", async () => {
    const calls: string[][] = [];
    const deps = depsFromScript((argv) => {
      calls.push([...argv]);
      if (argv[0] === "true") return okRun("");
      if (argv[1] === "--version") return okRun("0.4.4");
      if (argv[1] === "daemon") return okRun("Daemon running (pid 1)");
      if (argv[1] === "ps") return okRun(JSON.stringify({ entries: [{ rigName: "kernel" }] }));
      return failRun();
    });
    const rows = await doctorLegs(sshHost, deps);
    expect(rows.map((r) => r.status)).toEqual(["pass", "pass", "pass", "pass"]);
    expect(calls).toContainEqual(["rig", "ps", "--json", "--limit", "5"]);
    expect(calls).not.toContainEqual(["rig", "whoami", "--json"]);
  });

  it("posture: UNKNOWN is never pass — unreadable sshd/ufw report unknown WITH fixes", async () => {
    const deps = depsFromScript((argv) => {
      const cmd = String(argv[2] ?? "");
      if (cmd.startsWith("id -u")) return okRun("1001");
      return okRun(""); // sshd -T, ufw, tailscale, ss all unreadable
    });
    const rows = await postureCheck(sshHost, deps);
    const byStep = Object.fromEntries(rows.map((r) => [r.step, r]));
    expect(must(byStep["nonroot-openrig-user"], "nonroot-openrig-user").status).toBe("pass");
    for (const step of ["root-ssh-disabled", "key-only-ssh", "ufw-default-deny-incoming", "tailnet-ingress-allowed", "tailscale-minimal-trust", "daemon-bind-not-public"]) {
      const row = must(byStep[step], step);
      expect(row.status, step).toBe("unknown");
      expect(row.fix, step).toBeTruthy();
    }
    // no public addr given -> probes are unknown, never silently pass
    expect(must(byStep["public-daemon-port-unreachable"], "public-daemon-port-unreachable").status).toBe("unknown");
  });

  it("posture: publicly reachable daemon port FAILS LOUDLY (the smoke-test hardening bar)", async () => {
    const deps = depsFromScript(() => okRun(""), "open");
    const rows = await postureCheck(sshHost, deps, { publicAddr: "203.0.113.7" });
    const probe = must(rows.find((r) => r.step === "public-daemon-port-unreachable"), "public-daemon-port-unreachable");
    expect(probe.status).toBe("fail");
    expect(probe.detail).toContain("203.0.113.7:7433");
  });

  // R2-B1 regressions — the two false-green classes, pinned.
  it("posture: a DENY rule on tailscale0 must NOT pass the ingress item", async () => {
    const deps = depsFromScript((argv) => {
      const cmd = String(argv[2] ?? "");
      if (cmd.includes("ufw status")) return okRun("Status: active\nDefault: deny (incoming), allow (outgoing)\nAnywhere on tailscale0 DENY IN Anywhere\n");
      return okRun("");
    });
    const rows = await postureCheck(sshHost, deps);
    const ingress = must(rows.find((r) => r.step === "tailnet-ingress-allowed"), "tailnet-ingress-allowed");
    expect(ingress.status).toBe("fail");
    expect(ingress.detail).toContain("no ALLOW IN");
  });

  it("posture: daemon bound to a SPECIFIC public IP fails exactly like a wildcard", async () => {
    const deps = depsFromScript((argv) => {
      const cmd = String(argv[2] ?? "");
      if (cmd.includes("ss -tln")) return okRun("LISTEN 0 511 148.113.200.37:7433 0.0.0.0:*");
      return okRun("");
    });
    const rows = await postureCheck(sshHost, deps);
    const bind = must(rows.find((r) => r.step === "daemon-bind-not-public"), "daemon-bind-not-public");
    expect(bind.status).toBe("fail");
    expect(bind.detail).toContain("148.113.200.37");
  });

  it("posture: tailnet CGNAT bind (100.64/10) passes; out-of-range 100.x fails", async () => {
    const mk = (addr: string) => depsFromScript((argv) => {
      const cmd = String(argv[2] ?? "");
      if (cmd.includes("ss -tln")) return okRun(`LISTEN 0 511 ${addr}:7433 0.0.0.0:*`);
      return okRun("");
    });
    const inRange = await postureCheck(sshHost, mk("100.103.199.127"));
    expect(must(inRange.find((r) => r.step === "daemon-bind-not-public"), "daemon-bind-not-public").status).toBe("pass");
    const outOfRange = await postureCheck(sshHost, mk("100.1.2.3"));
    expect(must(outOfRange.find((r) => r.step === "daemon-bind-not-public"), "daemon-bind-not-public").status).toBe("fail");
  });

  it("posture: multi-listener where ONE is public fails, naming the offender", async () => {
    const deps = depsFromScript((argv) => {
      const cmd = String(argv[2] ?? "");
      if (cmd.includes("ss -tln")) return okRun("LISTEN 0 511 127.0.0.1:7433 0.0.0.0:*\nLISTEN 0 511 203.0.113.9:7433 0.0.0.0:*");
      return okRun("");
    });
    const rows = await postureCheck(sshHost, deps);
    const bind = must(rows.find((r) => r.step === "daemon-bind-not-public"), "daemon-bind-not-public");
    expect(bind.status).toBe("fail");
    expect(bind.detail).toContain("203.0.113.9");
    expect(bind.detail).not.toContain("127.0.0.1:");
  });

  it("posture: Tailscale SSH enabled FAILS the minimal-trust item", async () => {
    const deps = depsFromScript((argv) => {
      const cmd = String(argv[2] ?? "");
      if (cmd.includes("tailscale status")) return okRun(JSON.stringify({ Self: { PrimaryRoutes: [] } }));
      if (cmd.includes("tailscale debug prefs")) return okRun(JSON.stringify({ RunSSH: true }));
      return okRun("");
    });
    const rows = await postureCheck(sshHost, deps);
    const ts = must(rows.find((r) => r.step === "tailscale-minimal-trust"), "tailscale-minimal-trust");
    expect(ts.status).toBe("fail");
    expect(ts.detail).toContain("Tailscale SSH enabled: true");
    expect(ts.fix).toContain("tailscale set --ssh=false");
  });

  it("posture: green path parses real-shaped outputs", async () => {
    const deps = depsFromScript((argv) => {
      const cmd = String(argv[2] ?? "");
      if (cmd.startsWith("id -u")) return okRun("1001");
      if (cmd.includes("sshd -T")) return okRun("permitrootlogin no\npasswordauthentication no\n");
      if (cmd.includes("ufw status")) return okRun("Status: active\nDefault: deny (incoming), allow (outgoing)\nAnywhere on tailscale0 ALLOW IN Anywhere\n");
      if (cmd.includes("tailscale status")) return okRun(JSON.stringify({ Self: { PrimaryRoutes: [] } }));
      if (cmd.includes("tailscale debug prefs")) return okRun(JSON.stringify({ RunSSH: false }));
      if (cmd.includes("ss -tln")) return okRun("LISTEN 0 511 127.0.0.1:7433 0.0.0.0:*");
      return okRun("");
    });
    const rows = await postureCheck(sshHost, deps, { publicAddr: "203.0.113.7" });
    const nonPass = rows.filter((r) => r.status !== "pass");
    expect(nonPass).toEqual([]);
  });

  it("posture over http transport: EVERY item unknown with the ssh fix (honest, no shell)", async () => {
    const httpHost: HostEntry = { id: "h1", transport: "http", url: "http://x" };
    const rows = await postureCheck(httpHost, { run: () => Promise.resolve(okRun("")), httpGet: () => Promise.resolve(({ status: 200, body: "" })), tcpProbe: () => Promise.resolve("closed") });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r: CheckRow) => r.status === "unknown")).toBe(true);
  });

  it("doctor over http: a host (URL only) with an answering daemon passes, with no token named (workspaces-06u5)", async () => {
    const anonHost: HostEntry = { id: "anon-h", transport: "http", url: "http://x" };
    const rows = await doctorLegs(anonHost, { run: () => Promise.resolve(okRun("")), httpGet: () => Promise.resolve(({ status: 200, body: "ok" })), tcpProbe: () => Promise.resolve("closed") });
    const reach = must(rows.find((r) => r.step === "transport-reachability"), "transport-reachability");
    expect(reach.status).toBe("pass");
    const identity = must(rows.find((r) => r.step === "remote-identity"), "remote-identity");
    expect(identity.status).toBe("pass");
    expect(identity.detail).toBe("daemon API answers (/api/ps)");
    expect(identity.detail).not.toMatch(/bearer|token|anonymous|authenticated/i);
  });

  // workspaces-06u5: no host carries a token, so a 401 or 403 on healthz means the daemon refused this host (it is not a tailnet
  // peer); the fix is to reach it over the tailnet, never to add or correct a token. A token in the environment changes nothing.
  it.each([401, 403])("doctor over http: a host that gets %i is told to reach it over the tailnet, never about a token", async (status) => {
    vi.stubEnv("DOCTOR_TOK", "tok-1");
    try {
      const host: HostEntry = { id: "anon-h", transport: "http", url: "http://x" };
      const rows = await doctorLegs(host, { run: () => Promise.resolve(okRun("")), httpGet: () => Promise.resolve(({ status, body: "no" })), tcpProbe: () => Promise.resolve("closed") });
      const reach = must(rows.find((r) => r.step === "transport-reachability"), "transport-reachability");
      expect(reach.status).toBe("fail");
      expect(reach.detail).toBe(`daemon reachable but refused this host (HTTP ${String(status)})`);
      expect(reach.fix).toContain("reach it over the tailnet");
      expect(`${reach.detail} ${reach.fix ?? ""}`).not.toMatch(/bearer|token|hosts\.yaml|Authorization/i);
    } finally { vi.unstubAllEnvs(); }
  });

  it("doctor CLI: unknown host id is the DISTINCT registry error", async () => {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(hostCommand({ run: () => Promise.resolve(okRun("")), httpGet: () => Promise.resolve(({ status: 200, body: "" })), tcpProbe: () => Promise.resolve("closed") }));
    const err: string[] = [];
    const oe = console.error; const oc = process.exitCode; process.exitCode = undefined;
    console.error = (...a: unknown[]) => err.push(a.join(" "));
    try {
      await capturePrelude();
      await prog.parseAsync(["node", "rig", "host", "doctor", "nope"]);
    } finally { console.error = oe; }
    const code = process.exitCode; process.exitCode = oc;
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("registry:");
    expect(err.join("\n")).toContain("unknown host id 'nope'");
  });

  it("doctor CLI: a missing remote rig prints the install the docs give, under umask 022, with scripts/install.sh as the fallback (workspaces-ix8)", async () => {
    await capturePrelude();
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(hostCommand(depsFromScript((argv) => (argv[0] === "true" ? okRun("") : failRun()))));
    const out: string[] = [];
    const ol = console.log; const oc = process.exitCode;
    console.log = (...a: unknown[]) => out.push(a.join(" "));
    try { await prog.parseAsync(["node", "rig", "host", "doctor", "seeded"]); } finally { console.log = ol; process.exitCode = oc; }
    const printed = out.join("\n");
    const fix = printed.split("\n").find((l) => l.trim().startsWith("fix:") && l.includes("@openrig/cli"));
    expect(fix).toBeDefined();
    expect(fix).toContain("(umask 022 && npm install -g @openrig/cli)");
    expect(fix).toContain("scripts/install.sh");
    expect(printed.match(/npm install -g @openrig\/cli/g)).toHaveLength(printed.match(/umask 022 && npm install -g @openrig\/cli/g)?.length ?? 0);
  });

  // seed a registry for the doctor CLI test above
  async function capturePrelude(): Promise<void> {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(hostCommand());
    const ol = console.log; console.log = () => { /* noop */ };
    try { await prog.parseAsync(["node", "rig", "host", "add", "--id", "seeded", "--transport", "ssh", "--target", "s.host"]); } finally { console.log = ol; }
  }
});
