import { codexSocketWrapperScript } from "../src/adapters/codex-socket-supervisor-sh.js";
// workspaces-hfdb.3: the pure part of a Codex seat's socket launch (design workspaces-hfdb-design.md, Amendments 1 and 2).
// The posture lives on BOTH processes (measured, Codex 0.166.0, evidence hfdb3/m33): the TUI reads it from the seat profile file
// selected with -p, and the app-server, which refuses -p (m32), takes the same keys as -c.
import { describe, expect, it } from "vitest";
import { parse as parseToml } from "smol-toml";
import { codexPostureArg, codexPostureDecision } from "../src/domain/yolo-mode.js";
import { codexCommandResumeToken } from "../src/domain/native-process-lineage.js";
import {
  CODEX_SEAT_PROFILE_NAME, codexSeatProfile, codexSeatProfileHolds, codexServerWritableRoots, codexSocketPathFits,
} from "../src/domain/provider/codex/codex-seat-socket-launch.js";
import { must } from "./helpers/must.js";

const FULL = { sandbox_mode: "danger-full-access", approval_policy: "never" };

describe("codexPostureDecision: the one posture decision, as keys", () => {
  const cases: [string, string | null, NodeJS.ProcessEnv, "floor" | "full_bypass" | "auto" | undefined][] = [
    ["floor, no profile", null, {}, undefined],
    ["floor, named profile", "team", {}, undefined],
    ["YOLO, no profile", null, { OPENRIG_YOLO: "1" }, undefined],
    ["YOLO, named profile", "team", { OPENRIG_YOLO: "true" }, undefined],
    ["full_bypass, named profile", "team", {}, "full_bypass"],
    ["resolved floor beats YOLO", "team", { OPENRIG_YOLO: "1" }, "floor"],
    ["auto, no profile", null, {}, "auto"],
  ];
  it.each(cases)("%s: agrees with codexPostureArg", (_name, profile, env, resolved) => {
    const decision = codexPostureDecision(profile, env, resolved);
    const asArg = (decision.profile ? ` -p ${decision.profile}` : "")
      + (decision.sandbox ? ` -s ${decision.sandbox}` : "") + (decision.approval ? ` -a ${decision.approval}` : "");
    expect(asArg).toBe(codexPostureArg(profile ? ` -p ${profile}` : "", env, resolved));
  });
});

describe("codexSeatProfile: the seat profile file and the server's -c keys", () => {
  it("full_bypass: the posture keys, the same on both processes", () => {
    const out = codexSeatProfile({ decision: { profile: null, sandbox: "danger-full-access", approval: "never" }, namedProfileText: null, writableRoots: [], networkAccess: false });
    if (!out.ok) throw new Error(out.reason);
    expect(parseToml(out.toml)).toEqual(FULL);
    expect(out.serverArgs).toEqual(["-c", 'sandbox_mode="danger-full-access"', "-c", 'approval_policy="never"']);
  });

  it("floor: workspace-write, the writable roots and the network as a table, all on the server too", () => {
    const out = codexSeatProfile({ decision: { profile: null, sandbox: "workspace-write", approval: null }, namedProfileText: null, writableRoots: ["/q/state", "/repo/.git"], networkAccess: true });
    if (!out.ok) throw new Error(out.reason);
    expect(parseToml(out.toml)).toEqual({ sandbox_mode: "workspace-write", sandbox_workspace_write: { writable_roots: ["/q/state", "/repo/.git"], network_access: true } });
    expect(out.serverArgs).toEqual(["-c", 'sandbox_mode="workspace-write"',
      "-c", 'sandbox_workspace_write.writable_roots=["/q/state","/repo/.git"]', "-c", "sandbox_workspace_write.network_access=true"]);
  });

  it("a named profile with the posture off: its keys exactly, and the server gets its permission keys", () => {
    const named = 'model = "m1"\nsandbox_mode = "workspace-write"\napproval_policy = "on-request"\n[tui]\nnotifications = true\n';
    const out = codexSeatProfile({ decision: { profile: "team", sandbox: null, approval: null }, namedProfileText: named, writableRoots: [], networkAccess: false });
    if (!out.ok) throw new Error(out.reason);
    expect(parseToml(out.toml)).toEqual(parseToml(named));
    expect(out.serverArgs).toEqual(["-c", 'sandbox_mode="workspace-write"', "-c", 'approval_policy="on-request"']);
  });

  it("a named profile under YOLO: its keys, with the posture set over them once each", () => {
    const named = 'model = "m1"\nsandbox_mode = "read-only"\napproval_policy = "untrusted"\n';
    const out = codexSeatProfile({ decision: { profile: "team", ...{ sandbox: "danger-full-access", approval: "never" } }, namedProfileText: named, writableRoots: [], networkAccess: false });
    if (!out.ok) throw new Error(out.reason);
    expect(parseToml(out.toml)).toEqual({ model: "m1", ...FULL });
    expect(out.toml.match(/^sandbox_mode\s*=/gm)).toHaveLength(1);
    expect(out.toml.match(/^approval_policy\s*=/gm)).toHaveLength(1);
  });

  it("a named profile's own writable roots are kept, the launch's added after them, without a repeat", () => {
    const named = '[sandbox_workspace_write]\nwritable_roots = ["/own", "/q/state"]\n';
    const out = codexSeatProfile({ decision: { profile: "team", sandbox: null, approval: null }, namedProfileText: named, writableRoots: ["/q/state", "/more"], networkAccess: false });
    if (!out.ok) throw new Error(out.reason);
    expect(parseToml(out.toml)).toEqual({ sandbox_workspace_write: { writable_roots: ["/own", "/q/state", "/more"] } });
  });

  it("a named profile that is missing or not TOML refuses socket mode, naming why", () => {
    expect(codexSeatProfile({ decision: { profile: "team", sandbox: null, approval: null }, namedProfileText: null, writableRoots: [], networkAccess: false }))
      .toEqual({ ok: false, reason: "named_profile_unreadable" });
    expect(codexSeatProfile({ decision: { profile: "team", sandbox: null, approval: null }, namedProfileText: "a = = 1", writableRoots: [], networkAccess: false }))
      .toEqual({ ok: false, reason: "named_profile_invalid" });
  });

  it("a named profile with the reserved name refuses socket mode", () => {
    expect(codexSeatProfile({ decision: { profile: CODEX_SEAT_PROFILE_NAME, sandbox: null, approval: null }, namedProfileText: "", writableRoots: [], networkAccess: false }))
      .toEqual({ ok: false, reason: "named_profile_reserved" });
  });

  it("a path with a quote or a backslash survives into the server's -c value as TOML", () => {
    const root = '/a "b"\\c';
    const out = codexSeatProfile({ decision: { profile: null, sandbox: "workspace-write", approval: null }, namedProfileText: null, writableRoots: [root], networkAccess: false });
    if (!out.ok) throw new Error(out.reason);
    const value = must(out.serverArgs[out.serverArgs.indexOf("-c", 2) + 1]).split("=").slice(1).join("=");
    expect(parseToml(`v = ${value}`)).toEqual({ v: [root] });
  });
});

describe("hfdb.3 review N1: the server's writable roots are the roots, byte for byte", () => {
  const floor = (roots: string[]) => codexSeatProfile({ decision: { profile: null, sandbox: "workspace-write", approval: null }, namedProfileText: null,
    writableRoots: roots, networkAccess: false });
  const serverRoots = (out: ReturnType<typeof floor>): unknown => {
    if (!out.ok) throw new Error(out.reason);
    const word = must(out.serverArgs.find((w) => w.startsWith("sandbox_workspace_write.writable_roots=")));
    return parseToml(`v = ${word.slice("sandbox_workspace_write.writable_roots=".length)}`)["v"];
  };
  it.each(["/a/[ b", "/c/ ]d", '/e/", "f', "/g/[ x ]", "/h/, "])("%s", (root) => {
    expect(serverRoots(floor([root]))).toEqual([root]);
  });
  it("several awkward roots together, in order", () => {
    const roots = ["/a/[ b", '/e/", "f', "/plain"];
    expect(serverRoots(floor(roots))).toEqual(roots);
  });
});

describe("hfdb.3 review U1: a named profile that narrows beyond the server's keys launches on paste", () => {
  const named = (text: string) => codexSeatProfile({ decision: { profile: "team", sandbox: null, approval: null }, namedProfileText: text,
    writableRoots: [], networkAccess: false });
  it.each([
    ["exclude_slash_tmp", "[sandbox_workspace_write]\nexclude_slash_tmp = true\n"],
    ["exclude_tmpdir_env_var", "[sandbox_workspace_write]\nexclude_tmpdir_env_var = true\n"],
    ["any other sandbox_workspace_write key", "[sandbox_workspace_write]\nfuture_key = 1\n"],
    ["default_permissions", 'default_permissions = "strict"\n'],
    ["permissions", "[permissions.strict]\nx = 1\n"],
    ["shell_environment_policy", '[shell_environment_policy]\ninherit = "core"\n'],
  ])("%s", (_name, text) => {
    expect(named(text)).toEqual({ ok: false, reason: "named_profile_narrows_beyond_server" });
  });
  it("the four keys the server gets, and keys that restrict nothing, are taken", () => {
    const out = named('model = "m"\nsandbox_mode = "workspace-write"\napproval_policy = "never"\n[sandbox_workspace_write]\nwritable_roots = ["/own"]\nnetwork_access = false\n');
    expect(out.ok).toBe(true);
  });
});

describe("codexSocketPathFits: sun_path budget (design section 4)", () => {
  const ofBytes = (n: number) => "/" + "a".repeat(n - 1);
  it("Linux: 107 bytes fit, 108 do not", () => {
    expect(codexSocketPathFits(ofBytes(107), "linux")).toBe(true);
    expect(codexSocketPathFits(ofBytes(108), "linux")).toBe(false);
  });
  it("macOS: 103 bytes fit, 104 do not", () => {
    expect(codexSocketPathFits(ofBytes(103), "darwin")).toBe(true);
    expect(codexSocketPathFits(ofBytes(104), "darwin")).toBe(false);
  });
  it("counts bytes, not characters", () => {
    expect(codexSocketPathFits("/" + "é".repeat(53), "linux")).toBe(true); // 107 bytes
    expect(codexSocketPathFits("/" + "é".repeat(54), "linux")).toBe(false); // 109 bytes
  });
});

describe("codexSocketWrapperScript: the shape the launch types", () => {
  const script = codexSocketWrapperScript({
    seatHome: "/h/codex-seats/s", sock: "/h/codex-seats/s/run/app.sock", log: "/h/codex-seats/s/run/app-server.log", cwd: "/w/repo",
    serverArgs: " -c 'sandbox_mode=\"workspace-write\"' app-server --listen 'unix:///h/codex-seats/s/run/app.sock'",
    tuiArgs: " -p openrig-seat --remote 'unix:///h/codex-seats/s/run/app.sock' resume T1",
    fallbackArgs: " --no-daemon -s workspace-write resume T1",
  });
  it("starts the server with its args, the TUI with its args, and the legacy command only as the fallback", () => {
    expect(script).toContain(`"$@" -c 'sandbox_mode="workspace-write"' app-server --listen`);
    expect(script).toContain(`"$@" -p openrig-seat --remote 'unix:///h/codex-seats/s/run/app.sock' resume T1`);
    expect(script).toContain(`exec "$@" --no-daemon -s workspace-write resume T1`);
    expect(script.indexOf("app-server")).toBeLessThan(script.indexOf("-p openrig-seat"));
  });
  it("pins CODEX_HOME to the seat home for both processes", () => {
    expect(script).toMatch(/^CODEX_HOME='\/h\/codex-seats\/s'; export CODEX_HOME$/m);
  });
});

describe("process lineage reads a socket seat's processes", () => {
  it("the remote TUI's resume token, past --remote and its socket", () => {
    expect(codexCommandResumeToken("/usr/local/bin/codex -p openrig-seat -c 'tui.terminal_title=[]' --remote unix:///h/run/app.sock resume T1")).toBe("T1");
  });
  it("a fresh remote TUI is fresh, and the seat's app-server is not a resume", () => {
    expect(codexCommandResumeToken("/usr/local/bin/codex -p openrig-seat --remote unix:///h/run/app.sock")).toBeUndefined();
    expect(codexCommandResumeToken("/usr/local/bin/codex -c sandbox_mode=workspace-write app-server --listen unix:///h/run/app.sock")).toBeUndefined();
  });
});

describe("workspaces-kox5: codexSeatProfileHolds, the seat profile a running TUI loaded against what OpenRig writes now", () => {
  const written = `sandbox_mode = "workspace-write"\nmodel = "m"\n\n[sandbox_workspace_write]\nwritable_roots = [ "/a", "/b" ]\nnetwork_access = true\n`;
  const CODEX_STATE = `\n[tui]\nscreen_reader_detection_done = true\n\n[tui.model_availability_nux]\n"gpt-6.1-sol" = 1\n`;
  it.each<[string, string | null, boolean]>([
    ["the same text", written, true],
    ["Codex's own [tui] state added (measured on a first launch)", written + CODEX_STATE, true],
    ["keys reordered", `[sandbox_workspace_write]\nnetwork_access = true\nwritable_roots = ["/a", "/b"]\n`.replace(/^/, `model = "m"\nsandbox_mode = "workspace-write"\n`), true],
    ["an approval_policy added", `approval_policy = "never"\n${written}`, false],
    ["a writable root added", written.replace(`"/b" ]`, `"/b", "/c" ]`), false],
    ["a writable root dropped", written.replace(`, "/b"`, ""), false],
    ["network_access dropped", written.replace("network_access = true\n", ""), false],
    ["sandbox_mode changed", written.replace("workspace-write", "danger-full-access"), false],
    ["a key OpenRig wrote changed (named profile model)", written.replace(`"m"`, `"n"`), false],
    ["a key OpenRig wrote removed", written.replace(`model = "m"\n`, ""), false],
    ["not TOML", "sandbox_mode = ", false],
    ["absent", null, false],
  ])("%s -> %s", (_name, actual, holds) => {
    expect(codexSeatProfileHolds(written, actual)).toBe(holds);
  });
});

describe("workspaces-kox5: codexSeatProfileHolds, a nested key OpenRig wrote from a named profile", () => {
  const written = `sandbox_mode = "workspace-write"\n\n[mcp_servers.x]\ncommand = "a"\n`;
  it("holds when the nested key is unchanged", () => { expect(codexSeatProfileHolds(written, written)).toBe(true); });
  it("refuses when the nested key changed", () => { expect(codexSeatProfileHolds(written, written.replace(`"a"`, `"b"`))).toBe(false); });
  it("refuses when the nested table is gone", () => { expect(codexSeatProfileHolds(written, `sandbox_mode = "workspace-write"\n`)).toBe(false); });
});

describe("workspaces-kox5: codexServerWritableRoots reads the server's table back", () => {
  it.each<[string, string[], string[] | null]>([
    ["the -c word", ["-c", 'sandbox_workspace_write.writable_roots=["/q","/repo/.git"]', "app-server"], ["/q", "/repo/.git"]],
    ["the --config word", ["--config", 'sandbox_workspace_write.writable_roots=["/q"]'], ["/q"]],
    ["absent", ["-c", 'sandbox_mode="workspace-write"'], []],
    ["not a TOML array of strings", ["-c", "sandbox_workspace_write.writable_roots=[1]"], null],
    ["not TOML", ["-c", "sandbox_workspace_write.writable_roots=[\"/q\""], null],
  ])("%s", (_name, args, roots) => {
    expect(codexServerWritableRoots(args)).toEqual(roots);
  });
});
