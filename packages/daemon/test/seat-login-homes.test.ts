// workspaces-fuenh: domain unit tests, Node adapter tests, and GET /api/seat/login-homes route tests.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { nodeCodexSeatAuthLocation } from "../src/adapters/node-codex-seat-auth-location.js";
import { buildLoginHomeProbeEnv, makeNodeLoginHomeStatusProbe } from "../src/adapters/node-login-home-status-probe.js";
import { logicalId } from "../src/domain/logical-id.js";
import { codexSeatHomePath } from "../src/domain/provider/codex/codex-seat-home.js";
import {
  buildLoginCommand,
  groupSeatLoginHomes,
  resolveSeatLoginHome,
  seatLoginHomesReader,
  type CodexSeatAuthLocation,
  type LoginHomeHostInfo,
  type LoginHomeSeat,
  type LoginHomeStatusProbe,
  type SeatLoginHomesReader,
} from "../src/domain/seat-login-homes/seat-login-homes.js";
import { InvalidSharedCodexHomeError } from "../src/domain/shared-codex-home.js";
import { createApp } from "../src/server.js";
import { createTestApp } from "./helpers/test-app.js";

const baseHost = (overrides: Partial<LoginHomeHostInfo> = {}): LoginHomeHostInfo => ({
  id: "stu",
  name: "stu",
  platform: "darwin",
  homeDir: "/Users/jima",
  openrigHome: "/Users/jima/.openrig",
  daemonClaudeConfigDir: undefined,
  daemonCodexHome: undefined,
  ...overrides,
});

const claudeSeat = (
  sessionName: string,
  id: string,
  rigName: string,
  claudeConfigDir: string | null,
  lifecycleState: LoginHomeSeat["lifecycleState"] = "running",
): LoginHomeSeat => ({
  rigName,
  logicalId: logicalId(id),
  sessionName,
  runtime: "claude-code",
  lifecycleState,
  claudeConfigDir,
});

const codexSeat = (
  sessionName: string,
  id: string,
  rigName: string,
  lifecycleState: LoginHomeSeat["lifecycleState"] = "running",
): LoginHomeSeat => ({
  rigName,
  logicalId: logicalId(id),
  sessionName,
  runtime: "codex",
  lifecycleState,
  claudeConfigDir: null,
});

const sharedDefaultCodexLocation: CodexSeatAuthLocation = { resolve: () => ({ kind: "shared_default" }) };

describe("seat-login-homes domain (workspaces-fuenh)", () => {
  it("builds exact login commands for unset Claude default, explicit Claude home, Codex home, and paths with spaces", () => {
    expect(buildLoginCommand("claude", null, null)).toBe("claude auth login");
    expect(buildLoginCommand("claude", "CLAUDE_CONFIG_DIR", "/Users/jima/.claude-seat")).toBe(
      "CLAUDE_CONFIG_DIR=/Users/jima/.claude-seat claude auth login",
    );
    expect(buildLoginCommand("claude", "CLAUDE_CONFIG_DIR", "/Users/jim allen/.claude's")).toBe(
      "CLAUDE_CONFIG_DIR='/Users/jim allen/.claude'\"'\"'s' claude auth login",
    );
    expect(buildLoginCommand("codex", "CODEX_HOME", "/Users/jima/.codex")).toBe(
      "CODEX_HOME=/Users/jima/.codex codex login",
    );
    expect(buildLoginCommand("codex", null, null)).toBe("codex login");
  });

  it("separates a seat on its own Claude home from a seat on the unset daemon default and groups seats sharing a home", () => {
    const seats: LoginHomeSeat[] = [
      claudeSeat("build-impl@openrig", "build.impl", "openrig", "/Users/jima/.claude-seat"),
      claudeSeat("build-arch@openrig", "build.arch", "openrig", "/Users/jima/.claude-seat"),
      claudeSeat("exec-cos@openrig", "exec.cos", "openrig", null),
      codexSeat("verify-sec@openrig", "verify.sec", "openrig"),
    ];
    const groups = groupSeatLoginHomes(seats, "claude", baseHost(), sharedDefaultCodexLocation);
    expect(groups).toEqual([
      {
        home: "/Users/jima/.claude",
        source: "daemon_default",
        envVar: null,
        envValue: null,
        loginCommand: "claude auth login",
        seats: [
          { rigName: "openrig", logicalId: logicalId("exec.cos"), sessionName: "exec-cos@openrig", lifecycleState: "running" },
        ],
      },
      {
        home: "/Users/jima/.claude-seat",
        source: "seat_home",
        envVar: "CLAUDE_CONFIG_DIR",
        envValue: "/Users/jima/.claude-seat",
        loginCommand: "CLAUDE_CONFIG_DIR=/Users/jima/.claude-seat claude auth login",
        seats: [
          { rigName: "openrig", logicalId: logicalId("build.arch"), sessionName: "build-arch@openrig", lifecycleState: "running" },
          { rigName: "openrig", logicalId: logicalId("build.impl"), sessionName: "build-impl@openrig", lifecycleState: "running" },
        ],
      },
    ]);
  });

  it("uses explicit CLAUDE_CONFIG_DIR when the daemon itself runs with CLAUDE_CONFIG_DIR set", () => {
    const seat = claudeSeat("exec-cos@openrig", "exec.cos", "openrig", null);
    const resolved = resolveSeatLoginHome(
      seat,
      "claude",
      baseHost({ daemonClaudeConfigDir: "/Users/jima/.claude-daemon" }),
      sharedDefaultCodexLocation,
    );
    expect(resolved).toEqual({
      home: "/Users/jima/.claude-daemon",
      source: "daemon_default",
      envVar: "CLAUDE_CONFIG_DIR",
      envValue: "/Users/jima/.claude-daemon",
    });
  });

  it("resolves Codex seats across shared default, external home pointing to shared or custom home, and seat-owned home", () => {
    const host = baseHost();
    const sharedSeat = codexSeat("verify-qa@openrig", "verify.qa", "openrig");
    const ownSeat = codexSeat("verify-sec@openrig", "verify.sec", "openrig");
    const customLinkSeat = codexSeat("verify-ops@openrig", "verify.ops", "openrig");
    const sharedLinkSeat = codexSeat("verify-screen@openrig", "verify.screen", "openrig");

    const ownHome = codexSeatHomePath(host.openrigHome, ownSeat.sessionName);
    const customLinkHome = codexSeatHomePath(host.openrigHome, customLinkSeat.sessionName);
    const sharedLinkHome = codexSeatHomePath(host.openrigHome, sharedLinkSeat.sessionName);

    const location: CodexSeatAuthLocation = {
      resolve: (seatHome) => {
        if (seatHome === ownHome) return { kind: "seat_owned", home: ownHome };
        if (seatHome === customLinkHome) return { kind: "external_home", home: "/Users/jima/.codex-ops" };
        if (seatHome === sharedLinkHome) return { kind: "external_home", home: "/Users/jima/.codex" };
        return { kind: "shared_default" };
      },
    };

    const groups = groupSeatLoginHomes(
      [sharedSeat, ownSeat, customLinkSeat, sharedLinkSeat, claudeSeat("exec-cos@openrig", "exec.cos", "openrig", null)],
      "codex",
      host,
      location,
    );
    expect(groups).toEqual([
      {
        home: "/Users/jima/.codex",
        source: "daemon_default",
        envVar: "CODEX_HOME",
        envValue: "/Users/jima/.codex",
        loginCommand: "CODEX_HOME=/Users/jima/.codex codex login",
        seats: [
          { rigName: "openrig", logicalId: logicalId("verify.qa"), sessionName: "verify-qa@openrig", lifecycleState: "running" },
          { rigName: "openrig", logicalId: logicalId("verify.screen"), sessionName: "verify-screen@openrig", lifecycleState: "running" },
        ],
      },
      {
        home: "/Users/jima/.codex-ops",
        source: "seat_home",
        envVar: "CODEX_HOME",
        envValue: "/Users/jima/.codex-ops",
        loginCommand: "CODEX_HOME=/Users/jima/.codex-ops codex login",
        seats: [
          { rigName: "openrig", logicalId: logicalId("verify.ops"), sessionName: "verify-ops@openrig", lifecycleState: "running" },
        ],
      },
      {
        home: ownHome,
        source: "seat_home",
        envVar: "CODEX_HOME",
        envValue: ownHome,
        loginCommand: `CODEX_HOME=${ownHome} codex login`,
        seats: [
          { rigName: "openrig", logicalId: logicalId("verify.sec"), sessionName: "verify-sec@openrig", lifecycleState: "running" },
        ],
      },
    ]);
  });

  it("refuses a relative daemon CODEX_HOME rather than guessing against cwd", () => {
    const seat = codexSeat("verify-qa@openrig", "verify.qa", "openrig");
    expect(() =>
      resolveSeatLoginHome(seat, "codex", baseHost({ daemonCodexHome: "relative/.codex" }), sharedDefaultCodexLocation),
    ).toThrow(InvalidSharedCodexHomeError);
  });

  it("filters by rig and invokes the probe once per distinct home only when probe=true, failing closed on throw", async () => {
    const probeCalls: [string, string | null, string | null][] = [];
    const probe: LoginHomeStatusProbe = {
      check: (rt, envVar, envValue) => {
        probeCalls.push([rt, envVar, envValue]);
        if (envValue === "/Users/jima/.claude-broken") return Promise.reject(new Error("boom"));
        return Promise.resolve(envValue === null ? "logged_in" : "not_logged_in");
      },
    };
    const reader = seatLoginHomesReader({
      seats: () => [
        claudeSeat("exec-cos@openrig", "exec.cos", "openrig", null),
        claudeSeat("build-impl@openrig", "build.impl", "openrig", "/Users/jima/.claude-seat"),
        claudeSeat("build-impl2@openrig", "build.impl2", "openrig", "/Users/jima/.claude-seat"),
        claudeSeat("build-impl3@openrig", "build.impl3", "openrig", "/Users/jima/.claude-broken"),
        claudeSeat("exec-cos@other", "exec.cos", "other", "/Users/jima/.claude-other"),
      ],
      hostInfo: () => baseHost(),
      codexAuthLocation: sharedDefaultCodexLocation,
      probe,
    });

    const unprobed = await reader.read({ runtime: "claude", rigName: "openrig", probe: false });
    expect(probeCalls).toEqual([]);
    expect(unprobed.rig).toBe("openrig");
    expect(unprobed.homes.map((h) => [h.home, h.state])).toEqual([
      ["/Users/jima/.claude", undefined],
      ["/Users/jima/.claude-broken", undefined],
      ["/Users/jima/.claude-seat", undefined],
    ]);

    const probed = await reader.read({ runtime: "claude", rigName: "openrig", probe: true });
    expect(probeCalls).toEqual([
      ["claude", null, null],
      ["claude", "CLAUDE_CONFIG_DIR", "/Users/jima/.claude-broken"],
      ["claude", "CLAUDE_CONFIG_DIR", "/Users/jima/.claude-seat"],
    ]);
    expect(probed.homes.map((h) => [h.home, h.state])).toEqual([
      ["/Users/jima/.claude", "logged_in"],
      ["/Users/jima/.claude-broken", "unavailable"],
      ["/Users/jima/.claude-seat", "not_logged_in"],
    ]);
  });
});

describe("seat-login-homes Node adapters (workspaces-fuenh)", () => {
  it("nodeCodexSeatAuthLocation translates metadata only (absent, unreadable 0000 regular file, absolute & relative symlinks, directory)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-loc-"));
    try {
      expect(nodeCodexSeatAuthLocation.resolve(path.join(root, "missing"))).toEqual({ kind: "shared_default" });

      const ownDir = path.join(root, "own");
      fs.mkdirSync(ownDir);
      const ownFile = path.join(ownDir, "auth.json");
      fs.writeFileSync(ownFile, '{"token":"SECRET_NEVER_OPENED"}', { mode: 0o600 });
      fs.chmodSync(ownFile, 0o000);
      try {
        expect(nodeCodexSeatAuthLocation.resolve(ownDir)).toEqual({ kind: "seat_owned", home: ownDir });
      } finally {
        fs.chmodSync(ownFile, 0o600);
      }

      const linkDir = path.join(root, "linked");
      fs.mkdirSync(linkDir);
      fs.symlinkSync("/Users/jima/.codex-custom/auth.json", path.join(linkDir, "auth.json"));
      expect(nodeCodexSeatAuthLocation.resolve(linkDir)).toEqual({
        kind: "external_home",
        home: "/Users/jima/.codex-custom",
      });

      const relLinkDir = path.join(root, "rel-linked");
      fs.mkdirSync(relLinkDir);
      fs.symlinkSync("../shared-codex/auth.json", path.join(relLinkDir, "auth.json"));
      expect(nodeCodexSeatAuthLocation.resolve(relLinkDir)).toEqual({
        kind: "external_home",
        home: path.join(root, "shared-codex"),
      });

      const subDir = path.join(root, "dir-named-auth");
      fs.mkdirSync(path.join(subDir, "auth.json"), { recursive: true });
      expect(nodeCodexSeatAuthLocation.resolve(subDir)).toEqual({ kind: "shared_default" });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("buildLoginHomeProbeEnv strips terminal/seat variables and sets or deletes CLAUDE_CONFIG_DIR and CODEX_HOME strictly", () => {
    const base = {
      PATH: "/usr/bin",
      CLAUDE_CONFIG_DIR: "/ambient/claude",
      CODEX_HOME: "/ambient/codex",
      OPENRIG_SEAT_CREDENTIAL: "secret-cred",
      RIGGED_NODE_ID: "node-1",
      CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1",
      CLAUDECODE: "1",
      TMUX: "/tmp/tmux-1000/default,1,0",
      KEEP_ME: "yes",
    };
    const defaultClaude = buildLoginHomeProbeEnv("claude", null, null, base, {
      homeDir: "/home/u",
      terminalClientVariables: ["TMUX"],
    });
    expect(defaultClaude["CLAUDE_CONFIG_DIR"]).toBeUndefined();
    expect(defaultClaude["DISABLE_AUTOUPDATER"]).toBe("1");
    expect(defaultClaude["HOME"]).toBe("/home/u");
    expect(defaultClaude["OPENRIG_SEAT_CREDENTIAL"]).toBeUndefined();
    expect(defaultClaude["RIGGED_NODE_ID"]).toBeUndefined();
    expect(defaultClaude["CLAUDE_CODE_EXPERIMENTAL_CODE_MODE"]).toBeUndefined();
    expect(defaultClaude["CLAUDECODE"]).toBeUndefined();
    expect(defaultClaude["TMUX"]).toBeUndefined();
    expect(defaultClaude["KEEP_ME"]).toBe("yes");

    const customClaude = buildLoginHomeProbeEnv("claude", "CLAUDE_CONFIG_DIR", "/home/u/.claude-seat", base, {
      homeDir: "/home/u",
      terminalClientVariables: ["TMUX"],
    });
    expect(customClaude["CLAUDE_CONFIG_DIR"]).toBe("/home/u/.claude-seat");

    const customCodex = buildLoginHomeProbeEnv("codex", "CODEX_HOME", "/home/u/.codex-alt", base, {
      homeDir: "/home/u",
      terminalClientVariables: ["TMUX"],
    });
    expect(customCodex["CODEX_HOME"]).toBe("/home/u/.codex-alt");

    const unsetCodex = buildLoginHomeProbeEnv("codex", null, null, base, {
      homeDir: "/home/u",
      terminalClientVariables: ["TMUX"],
    });
    expect(unsetCodex["CODEX_HOME"]).toBeUndefined();
  });

  it("makeNodeLoginHomeStatusProbe checks exit code only with target home env set/unset and ignores leaky stdout/stderr", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "login-probe-"));
    const binDir = path.join(root, "bin");
    const homeDir = path.join(root, "home");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    const logFile = path.join(homeDir, "calls.log");
    const SENTINEL = "CANARY_DAEMON_PROBE_TOKEN_98765";

    try {
      fs.writeFileSync(
        path.join(binDir, "claude"),
        `#!/bin/sh
echo "claude:$*:\${CLAUDE_CONFIG_DIR-__UNSET__}" >> "${logFile}"
echo "${SENTINEL}"
echo "${SENTINEL}" 1>&2
if [ "\${CLAUDE_CONFIG_DIR-__UNSET__}" = "__UNSET__" ]; then exit 0; fi
exit 1
`,
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(binDir, "codex"),
        `#!/bin/sh
echo "codex:$*:\${CODEX_HOME-__UNSET__}" >> "${logFile}"
echo "${SENTINEL}"
echo "${SENTINEL}" 1>&2
if [ "\${CODEX_HOME-__UNSET__}" = "/ok/codex" ]; then exit 0; fi
exit 1
`,
        { mode: 0o755 },
      );

      const probe = makeNodeLoginHomeStatusProbe({
        host: {
          environment: () => ({ PATH: `${binDir}:${process.env["PATH"] ?? ""}`, CLAUDE_CONFIG_DIR: "/ambient-must-not-leak" }),
          homeDir: () => homeDir,
          terminalClientVariables: () => [],
        },
        timeoutMs: 5_000,
      });

      expect(await probe.check("claude", null, null)).toBe("logged_in");
      expect(await probe.check("claude", "CLAUDE_CONFIG_DIR", "/seat/claude")).toBe("not_logged_in");
      expect(await probe.check("codex", "CODEX_HOME", "/ok/codex")).toBe("logged_in");
      expect(await probe.check("codex", "CODEX_HOME", "/out/codex")).toBe("not_logged_in");

      const calls = fs.readFileSync(logFile, "utf8").trim().split("\n");
      expect(calls).toEqual([
        "claude:auth status:__UNSET__",
        "claude:auth status:/seat/claude",
        "codex:login status:/ok/codex",
        "codex:login status:/out/codex",
      ]);

      const missingProbe = makeNodeLoginHomeStatusProbe({
        host: {
          environment: () => ({ PATH: "/nonexistent-empty-bin-dir" }),
          homeDir: () => homeDir,
          terminalClientVariables: () => [],
        },
        timeoutMs: 2_000,
      });
      expect(await missingProbe.check("claude", null, null)).toBe("unavailable");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("GET /api/seat/login-homes route (workspaces-fuenh)", () => {
  const buildApp = (reader?: SeatLoginHomesReader) => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    return createApp({ ...createTestApp(db).appDependencies, ...(reader ? { seatLoginHomes: reader } : {}) });
  };

  it("answers 503 when seatLoginHomes port is not wired", async () => {
    const res = await buildApp().request("/api/seat/login-homes?runtime=claude");
    expect(res.status).toBe(503);
  });

  it("answers 400 for missing/unsupported runtime and invalid probe query values", async () => {
    const reader: SeatLoginHomesReader = {
      read: () => Promise.resolve({ runtime: "claude", rig: null, host: { id: "h", name: "h", platform: "linux", homeDir: "/home/h" }, statusCheckScope: "local_only", homes: [] }),
    };
    const app = buildApp(reader);
    expect((await app.request("/api/seat/login-homes")).status).toBe(400);
    expect((await app.request("/api/seat/login-homes?runtime=pi")).status).toBe(400);
    expect((await app.request("/api/seat/login-homes?runtime=claude-code")).status).toBe(400);
    expect((await app.request("/api/seat/login-homes?runtime=claude&probe=maybe")).status).toBe(400);
  });

  it("forwards runtime, rig, and probe flags to SeatLoginHomesReader and returns 400 on InvalidSharedCodexHomeError", async () => {
    const calls: { runtime: string; rigName?: string | undefined; probe?: boolean | undefined }[] = [];
    const reader: SeatLoginHomesReader = {
      read: (opts) => {
        calls.push(opts);
        if (opts.rigName === "bad-codex") {
          return Promise.reject(new InvalidSharedCodexHomeError("CODEX_HOME must be absolute"));
        }
        return Promise.resolve({
          runtime: opts.runtime,
          rig: opts.rigName ?? null,
          host: { id: "stu", name: "stu", platform: "darwin", homeDir: "/Users/jima" },
          statusCheckScope: "local_only",
          homes: [
            {
              home: "/Users/jima/.claude-seat",
              source: "seat_home",
              envVar: "CLAUDE_CONFIG_DIR",
              envValue: "/Users/jima/.claude-seat",
              loginCommand: "CLAUDE_CONFIG_DIR=/Users/jima/.claude-seat claude auth login",
              seats: [{ rigName: "openrig", logicalId: logicalId("build.impl"), sessionName: "build-impl@openrig", lifecycleState: "running" }],
              ...(opts.probe ? { state: "not_logged_in" as const } : {}),
            },
          ],
        });
      },
    };
    const app = buildApp(reader);

    const res1 = await app.request("/api/seat/login-homes?runtime=claude&rig=openrig");
    expect(res1.status).toBe(200);
    expect(await res1.json()).toMatchObject({
      runtime: "claude",
      rig: "openrig",
      host: { id: "stu", platform: "darwin" },
      homes: [{ home: "/Users/jima/.claude-seat", loginCommand: "CLAUDE_CONFIG_DIR=/Users/jima/.claude-seat claude auth login" }],
    });

    const res2 = await app.request("/api/seat/login-homes?runtime=codex&probe=1");
    expect(res2.status).toBe(200);
    expect(await res2.json()).toMatchObject({
      runtime: "codex",
      rig: null,
      homes: [{ state: "not_logged_in" }],
    });

    const res3 = await app.request("/api/seat/login-homes?runtime=codex&rig=bad-codex");
    expect(res3.status).toBe(400);
    expect(await res3.json()).toMatchObject({ error: "codex_home_refused" });

    expect(calls).toEqual([
      { runtime: "claude", rigName: "openrig", probe: false },
      { runtime: "codex", rigName: undefined, probe: true },
      { runtime: "codex", rigName: "bad-codex", probe: false },
    ]);
  });
});
