// Captures, the session-environment read, pipe-pane, the pane command and pid reads, the window option and
// resize, and the unguarded kill address the exact session. tmux resolves a bare `-t name` by prefix when no session
// has that exact name (checked against tmux 3.6a: with only `dev-impl@my-rig2` alive, `capture-pane -t
// dev-impl@my-rig` printed its screen, `show-environment` read its environment, `pipe-pane` attached to it,
// `display-message` reported its command and pid, `set-option -w` and `resize-window` changed its window, and
// `kill-session` killed it). So a seat whose session just ended must read as missing and must not act on its prefix
// sibling. The fake tmux below resolves targets the same way, in both exec modes.
import { describe, it, expect } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { tmuxAttachCommand } from "../src/adapters/tmux-server.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

interface Session {
  screen: string; env: Record<string, string>; pipedTo?: string | undefined;
  command?: string; pid?: number; options?: Record<string, string>; size?: string;
  dead?: boolean; cursor?: string; activity?: number; respawned?: boolean; viewed?: boolean;
}
type Sessions = Map<string, Session>;

/** tmux's session resolution: `=name` is exact; a bare name is exact first, then a unique prefix. `%N` is a pane id. */
function resolve(target: string, sessions: Sessions): string | null {
  const names = [...sessions.keys()];
  if (/^[%@$]\d+$/.test(target)) return names[Number(target.slice(1))] ?? null;
  if (target.startsWith("=")) {
    const name = target.slice(1).replace(/:.*$/, "");
    return sessions.has(name) ? name : null;
  }
  const name = target.replace(/:.*$/, "");
  if (sessions.has(name)) return name;
  const matches = names.filter((n) => n.startsWith(name));
  return matches.length === 1 ? must(matches[0]) : null;
}

function runTmux(argv: string[], sessions: Sessions): string {
  if (argv[1] === "show-environment" && argv[2] === "-g") return ""; // the server's global environment: clean here
  const flag = argv[1] === "detach-client" ? "-s" : "-t";
  const target = must(argv[argv.indexOf(flag) + 1]);
  // Even session-scoped options use a target-pane. An unqualified =name is not a session target here.
  const cmd = argv[1];
  if ((cmd === "set-option" || cmd === "show-option") && target.startsWith("=") && !target.includes(":")) {
    throw new Error(`no such session: ${target}`);
  }
  const name = resolve(target, sessions);
  if (name === null) {
    if (argv[1] === "display-message") return "\n"; // tmux 3.6a: an unresolved target prints empty fields, exit 0
    if (argv[1] === "detach-client") throw new Error("no current client");
    throw new Error(`can't find session: ${target.replace(/^=/, "").replace(/:$/, "")}`);
  }
  const session = must(sessions.get(name));
  switch (argv[1]) {
    case "list-windows": return `0|${name}|1|1\n`;
    case "display-message": {
      const format = must(argv[argv.length - 1]);
      const value = format === "#{pane_pid}" ? session.pid
        : format === "#{pane_dead}" ? Number(session.dead ?? false)
        : format === "#{window_activity}" ? session.activity
        : format.includes("#{cursor_x}") ? session.cursor : session.command;
      return `${typeof value === "number" ? String(value) : value ?? "undefined"}\n`;
    }
    case "set-option": { session.options = { ...session.options, [must(argv[argv.length - 2])]: must(argv[argv.length - 1]) }; return ""; }
    case "show-option": return `${session.options?.[must(argv[argv.length - 1])] ?? ""}\n`;
    case "respawn-pane": session.respawned = true; return "";
    case "switch-client":
    case "attach": session.viewed = true; return "";
    case "resize-window": {
      const x = argv[argv.indexOf("-x") + 1], y = argv[argv.indexOf("-y") + 1];
      if (x === undefined || y === undefined) throw new Error("resize dimensions missing");
      session.size = `${x}x${y}`; return "";
    }
    case "detach-client": throw new Error("no current client");
    case "kill-session": { sessions.delete(name); return ""; }
    case "capture-pane": return session.screen;
    case "show-environment": return Object.entries(session.env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
    case "pipe-pane": { session.pipedTo = argv[argv.indexOf("-t") + 2]; return ""; }
    default: throw new Error(`unexpected tmux command ${argv[1] ?? "undefined"}`);
  }
}

/** The shell-string mode: split the legacy command back into argv (single quotes, plain double quotes). */
function shellToArgv(cmd: string): string[] {
  const argv: string[] = [];
  for (const m of cmd.matchAll(/'((?:[^']|'"'"')*)'|"([^"]*)"|(\S+)/g)) {
    argv.push(m[1] !== undefined ? m[1].replace(/'"'"'/g, "'") : m[2] !== undefined ? m[2] : must(m[3]));
  }
  return argv;
}

const SIBLING = "dev-impl@my-rig2";
const GONE = "dev-impl@my-rig";

describe("fake tmux missing-value diagnostics", () => {
  it("preserves an absent display value", () => {
    const sessions: Sessions = new Map([["fixture", { screen: "", env: {} }]]);
    expect(runTmux(["tmux", "display-message", "-t", "=fixture:", "#{pane_pid}"], sessions)).toBe("undefined\n");
  });

  it("refuses an incomplete resize", () => {
    const sessions: Sessions = new Map([["fixture", { screen: "", env: {} }]]);
    expect(() => runTmux(["tmux", "resize-window", "-t", "=fixture:", "-x", "80", "-y"], sessions))
      .toThrow("resize dimensions missing");
    expect(() => runTmux(["tmux", "resize-window", "-t", "=fixture:", "-y", "24", "-x"], sessions))
      .toThrow("resize dimensions missing");
  });

  it("names an absent command in the refusal", () => {
    const sessions: Sessions = new Map([["tmux", { screen: "", env: {} }]]);
    expect(() => runTmux(["tmux"], sessions)).toThrow("unexpected tmux command undefined");
  });
});

describe("generated attach command targets the exact session", () => {
  it("refuses the prefix sibling after the intended session disappears", () => {
    const sessions: Sessions = new Map([[GONE, { screen: "intended", env: {} }], [SIBLING, { screen: "sibling", env: {} }]]);
    const args = shellToArgv(tmuxAttachCommand(GONE)).map((arg) => arg.startsWith("\\=") ? arg.slice(1) : arg);
    expect(runTmux(args, sessions)).toBe("");
    sessions.delete(GONE);
    expect(() => runTmux(args, sessions)).toThrow("can't find session");
    expect(sessions.get(SIBLING)?.viewed).toBeUndefined();
  });
});

describe("exact session targets for capture, session environment and pipe-pane", () => {
  for (const mode of ["shell", "argv"] as const) {
    function adapter(sessions: Sessions) {
      const calls: string[][] = [];
      const run = (argv: string[]) => { calls.push(argv); return runTmux(argv, sessions); };
      const a = mode === "argv"
        ? new TmuxAdapter(() => Promise.reject(new Error("shell path unused")), undefined, (argv: string[]) => Promise.resolve(run(argv)))
        : new TmuxAdapter((cmd: string) => Promise.resolve(run(shellToArgv(cmd))));
      return { a, calls };
    }
    const onlySibling = (): Sessions => new Map([
      [SIBLING, { screen: "SIBLING-SCREEN\n", env: { OPENRIG_PROBE: "yes" }, command: "cat", pid: 4242, size: "120x40" }],
    ]);

    it(`${mode}: listWindows refuses a prefix sibling after the intended session disappears`, async () => {
      const sessions = onlySibling();
      sessions.set(GONE, { screen: "intended", env: {} });
      const { a, calls } = adapter(sessions);
      expect((await a.listWindows(GONE)).map((window) => window.name)).toEqual([GONE]);
      sessions.delete(GONE);
      await expect(a.listWindows(GONE)).rejects.toThrow("can't find session");
      expect(calls.map((args) => args[args.indexOf("-t") + 1])).toEqual([`=${GONE}`, `=${GONE}`]);
    });

    it(`${mode}: listWindows treats @1 as a session name, not a window id`, async () => {
      const sessions: Sessions = new Map([
        ["@1", { screen: "intended", env: {} }],
        ["sibling", { screen: "other", env: {} }],
      ]);
      const { a } = adapter(sessions);
      expect((await a.listWindows("@1")).map((window) => window.name)).toEqual(["@1"]);
    });

    it(`${mode}: remaining: respawning an ended session does not respawn its sibling`, async () => {
      const sessions = onlySibling();
      const { a } = adapter(sessions);
      expect(await a.respawnPane(GONE, "cat")).toMatchObject({ ok: false });
      expect(must(sessions.get(SIBLING)).respawned).toBeUndefined();
    });

    it(`${mode}: a qualified missing session cannot switch to its prefix sibling`, async () => {
      const sessions = onlySibling();
      const { a, calls } = adapter(sessions);
      expect(await a.switchClient("client", `${GONE}:0`)).toMatchObject({ ok: false });
      expect(sessions.get(SIBLING)?.viewed).toBeUndefined();
      expect(calls[0]?.[calls[0].indexOf("-t") + 1]).toBe(`=${GONE}:0`);
    });

    it(`${mode}: remaining: switching to an ended session leaves the client alone`, async () => {
      const sessions = onlySibling();
      const { a } = adapter(sessions);
      expect(await a.switchClient("client", GONE)).toMatchObject({ ok: false });
      expect(must(sessions.get(SIBLING)).viewed).toBeUndefined();
    });

    it(`${mode}: remaining: remain-on-exit does not change a sibling pane`, async () => {
      const sessions = onlySibling();
      const { a } = adapter(sessions);
      expect(await a.setRemainOnExit(GONE, true)).toMatchObject({ ok: false });
      expect(must(sessions.get(SIBLING)).options).toBeUndefined();
    });

    it(`${mode}: remaining: a dead sibling is not evidence the addressed pane is dead`, async () => {
      const sessions = onlySibling(); must(sessions.get(SIBLING)).dead = true;
      const { a } = adapter(sessions);
      // display-message returns an empty field for a missing name (exit 0), not pane_dead=1.
      expect(await a.isPaneDead(GONE)).toBe(false);
    });

    it(`${mode}: remaining: cursor coordinates do not come from the sibling`, async () => {
      const sessions = onlySibling(); must(sessions.get(SIBLING)).cursor = "2|3|80|24";
      const { a } = adapter(sessions);
      expect(await a.getPaneCursorPosition(GONE)).toBeNull();
    });

    it(`${mode}: remaining: activity does not come from the sibling`, async () => {
      const sessions = onlySibling(); must(sessions.get(SIBLING)).activity = 1790000100;
      const { a } = adapter(sessions);
      expect(await a.readPaneLastActivity(GONE)).toBeNull();
    });

    it(`${mode}: remaining: session option writes leave the sibling alone`, async () => {
      const sessions = onlySibling();
      const { a } = adapter(sessions);
      expect(await a.setSessionOption(GONE, "@probe", "new")).toMatchObject({ ok: false });
      expect(must(sessions.get(SIBLING)).options).toBeUndefined();
    });

    it(`${mode}: remaining: session option reads do not come from the sibling`, async () => {
      const sessions = onlySibling(); must(sessions.get(SIBLING)).options = { "@probe": "sibling" };
      const { a } = adapter(sessions);
      expect(await a.getSessionOption(mintSessionName(GONE), "@probe")).toBeNull();
    });

    for (const target of [GONE, "%1", "@1", "$1", `=${GONE}:0.0`]) {
      it(`${mode}: remaining: live name/id/qualified target ${target} still addresses itself`, async () => {
        const sessions: Sessions = new Map([...onlySibling(), [GONE, {
          screen: "OWN", env: {}, cursor: "2|3|80|24", activity: 1790000100, dead: true,
        }]]);
        const { a, calls } = adapter(sessions);
        expect(await a.isPaneDead(target)).toBe(true);
        expect(await a.getPaneCursorPosition(target)).toEqual({ x: 2, y: 3, width: 80, height: 24 });
        expect(await a.readPaneLastActivity(target)).toBe(1790000100);
        expect(await a.setSessionOption(target, "@probe", "own")).toEqual({ ok: true });
        expect(await a.getSessionOption(mintSessionName(target), "@probe")).toBe("own");
        expect(await a.setRemainOnExit(target, true)).toEqual({ ok: true });
        expect(await a.respawnPane(target, "cat")).toEqual({ ok: true });
        expect(await a.switchClient("client", target)).toEqual({ ok: true });
        expect(sessions.get(GONE)).toMatchObject({ respawned: true, viewed: true, options: { "@probe": "own", "remain-on-exit": "on" } });
        expect(must(sessions.get(SIBLING)).options).toBeUndefined();
        // The respawn's server-wide read of inherited parent-session identity addresses no session.
        expect(calls.filter((c) => !c.includes("-t")).map((c) => c.join(" "))).toEqual(["tmux show-environment -g"]);
        if (target !== GONE) expect(calls.filter((c) => c.includes("-t")).every((c) => c[c.indexOf("-t") + 1] === target)).toBe(true);
      });
    }

    it(`${mode}: the pane command and pid of an ended session are null, not the sibling's`, async () => {
      const { a, calls } = adapter(onlySibling());
      expect(await a.getPaneCommand(GONE)).toBeNull();
      expect(await a.getPanePid(GONE)).toBeNull();
      expect(calls.map((c) => c[c.indexOf("-t") + 1])).toEqual([`=${GONE}:`, `=${GONE}:`]);
    });

    it(`${mode}: a window option or resize on an ended session fails and leaves the sibling's window alone`, async () => {
      const sessions = onlySibling();
      const { a } = adapter(sessions);
      expect(await a.setWindowOption(GONE, "automatic-rename", "off")).toMatchObject({ ok: false });
      expect(await a.resizeWindow(GONE, 50, 20)).toMatchObject({ ok: false });
      expect(sessions.get(SIBLING)).toMatchObject({ size: "120x40" });
      expect(must(sessions.get(SIBLING)).options).toBeUndefined();
    });

    it(`${mode}: killing an ended session by name kills nothing; the sibling survives`, async () => {
      const sessions = onlySibling();
      const { a, calls } = adapter(sessions);
      expect(await a.killSession(GONE)).toMatchObject({ ok: false, code: "session_not_found" });
      expect([...sessions.keys()]).toEqual([SIBLING]);
      expect(calls.map((c) => c[c.indexOf(c[1] === "detach-client" ? "-s" : "-t") + 1])).toEqual([`=${GONE}`, `=${GONE}`]);
    });

    it(`${mode}: the guarded kill's immutable $N id passes through and kills exactly that session`, async () => {
      const sessions: Sessions = new Map([...onlySibling(), [GONE, { screen: "OWN-SCREEN\n", env: {} }]]);
      const { a, calls } = adapter(sessions);
      const unchecked: unknown = Reflect.get(a, "killSessionUnchecked");
      if (typeof unchecked !== "function") throw new Error("missing killSessionUnchecked");
      expect(await (Reflect.apply(unchecked, a, ["$1"]) as Promise<{ ok: boolean }>)).toEqual({ ok: true });
      expect([...sessions.keys()]).toEqual([SIBLING]);
      expect(calls.map((c) => c[c.indexOf(c[1] === "detach-client" ? "-s" : "-t") + 1])).toEqual(["$1", "$1"]);
    });

    it(`${mode}: a live session's command, pid, window and kill act on itself only`, async () => {
      const sessions: Sessions = new Map([...onlySibling(), [GONE, { screen: "OWN-SCREEN\n", env: {}, command: "codex", pid: 7, size: "80x24" }]]);
      const { a } = adapter(sessions);
      expect(await a.getPaneCommand(GONE)).toBe("codex");
      expect(await a.getPanePid(GONE)).toBe(7);
      expect(await a.setWindowOption(GONE, "automatic-rename", "off")).toEqual({ ok: true });
      expect(await a.resizeWindow(GONE, 100, 30)).toEqual({ ok: true });
      expect(sessions.get(GONE)).toMatchObject({ size: "100x30", options: { "automatic-rename": "off" } });
      expect(sessions.get(SIBLING)).toMatchObject({ size: "120x40" });
      expect(await a.killSession(GONE)).toEqual({ ok: true });
      expect([...sessions.keys()]).toEqual([SIBLING]);
    });

    it(`${mode}: a capture of a session that has ended is missing, not its prefix sibling's screen`, async () => {
      const { a, calls } = adapter(onlySibling());
      expect(await a.capturePaneContent(GONE, 30)).toBeNull();
      expect(await a.capturePaneScreen(GONE)).toBeNull();
      expect(calls.map((c) => c[c.indexOf("-t") + 1])).toEqual([`=${GONE}:`, `=${GONE}:`]);
    });

    it(`${mode}: the session-environment read of an ended session is unknown, not its sibling's`, async () => {
      const { a } = adapter(onlySibling());
      expect(await a.hasSessionEnv(GONE, "OPENRIG_PROBE")).toBeNull();
    });

    it(`${mode}: pipe-pane on an ended session fails and leaves the sibling unpiped; stop does not touch the sibling`, async () => {
      const sessions = onlySibling();
      const { a } = adapter(sessions);
      expect(await a.startPipePane(mintSessionName(GONE), "/tmp/transcript.log")).toMatchObject({ ok: false, code: "session_not_found" });
      must(sessions.get(SIBLING)).pipedTo = "cat >> '/tmp/sibling.log'";
      expect(await a.stopPipePane(mintSessionName(GONE))).toMatchObject({ ok: false });
      expect(must(sessions.get(SIBLING)).pipedTo).toBe("cat >> '/tmp/sibling.log'");
    });

    it(`${mode}: a live session still reads and pipes itself; pane ids and explicit targets pass through`, async () => {
      const sessions: Sessions = new Map([...onlySibling(), [GONE, { screen: "OWN-SCREEN\n", env: {} }]]);
      const { a, calls } = adapter(sessions);
      expect(await a.capturePaneContent(GONE)).toBe("OWN-SCREEN\n");
      expect(await a.capturePaneScreen(GONE)).toBe("OWN-SCREEN\n");
      expect(await a.hasSessionEnv(GONE, "OPENRIG_PROBE")).toBe(false);
      expect(await a.startPipePane(mintSessionName(GONE), "/tmp/own.log")).toEqual({ ok: true });
      expect(must(sessions.get(GONE)).pipedTo).toBe("cat >> '/tmp/own.log'");
      expect(must(sessions.get(SIBLING)).pipedTo).toBeUndefined();
      expect(await a.capturePaneContent("%0")).toBe("SIBLING-SCREEN\n");
      expect(await a.capturePaneContent(`${GONE}:0.0`)).toBe("OWN-SCREEN\n");
      expect(await a.capturePaneContent("%dev")).toBeNull(); // a name that only starts like an id is still exact
      const targets = calls.map((c) => c[c.indexOf("-t") + 1]);
      expect(targets).toEqual([`=${GONE}:`, `=${GONE}:`, `=${GONE}`, `=${GONE}:`, "%0", `=${GONE}:0.0`, "=%dev:"]);
    });
  }
});
