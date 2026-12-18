// @gate-subprocess-targets: packages/cli/src/index.ts, packages/daemon/src/index.ts
// Seats must not inherit the identity of the Claude Code session or Herdr pane that started the daemon. The daemon hands each seat's
// terminal its environment (hc's `terminal.run.env`, written over the core's own), so a daemon started inside Claude Code and Herdr
// must not pass its parent's identity on. This drives the real CLI, daemon and a private hc core with a stub seat, then reads what
// the seat's process was given.
//
// The second arrangement the tmux version drove, a tmux server that already carried the parent identity before the daemon started,
// is not converted: it needs a core whose OWN environment holds the identity, and startHcScratch builds a core's environment from PATH
// alone, by design. hc-host.real.test.ts (PrivateCore, CLAUDECODE and HERDR_PANE_ID in the core's env, removed by the launch wrapper)
// pins that half.
import { describe, it, expect, afterEach } from "vitest";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareHermeticEnv, type HermeticScaffold } from "./helpers/hermetic-env.js";
import { spawnScenarioDaemon, runRig } from "./helpers/scenario-daemon.js";
import { stageTopologyRoot } from "./helpers/scenario-stage.js";
import { herdrAppDirsOn, pathWithoutHerdrApp } from "./helpers/path-without-herdr-app.js";
import { findHc, startHcScratch, type HcScratch } from "./helpers/hc-scratch.js";
import { HERDR_CORE_TERMINAL_ENV_KEYS, PARENT_SESSION_ENV_KEYS } from "../src/domain/parent-session-env.js";
import { SEAT_LABEL } from "../src/adapters/hc-host.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const rigBin = resolve(HERE, "../../cli/dist/bin-wrapper.js");

// workspaces-cn79: not the hc terminal names. The scaffold refuses them in childEnv (they pick a server), and inside a seat's terminal
// they are that terminal's own, set by hc. What happens to an inherited one is pinned where it applies: buildDaemonEnv
// (cli daemon-lifecycle.test.ts), the core's env (hc-core-systemd-scope.test.ts) and the seat wrapper (hc-host.test.ts).
// workspaces-8en0: nor OPENRIG_SEAT_CREDENTIAL. The scaffold refuses an OPENRIG_ name in childEnv (it routes state); that the daemon drops an inherited
// one is pinned by parent-session-env.test.ts (every name of the list) and by index.ts's start, which removes the list from its own env.
const PARENT_SESSION = Object.fromEntries([...PARENT_SESSION_ENV_KEYS, "CLAUDE_EFFORT"]
  .filter((k) => !(HERDR_CORE_TERMINAL_ENV_KEYS as readonly string[]).includes(k) && !k.startsWith("OPENRIG_")).map((k) => [k, `parent-${k}`]));
const CONFIGURATION = {
  CLAUDE_CONFIG_DIR: "/configured/claude",
  CODEX_HOME: "/configured/codex",
  CLAUDE_CODE_USE_BEDROCK: "1",
  ANTHROPIC_BASE_URL: "https://anthropic.example.test",
  OPENAI_BASE_URL: "https://openai.example.test",
};

function parseEnv(text: string, separator: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of text.split(separator)) {
    const eq = entry.indexOf("=");
    if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

describe.skipIf(!findHc())("seat environment from a daemon started inside Claude Code and Herdr", () => {
  const scaffolds: HermeticScaffold[] = [];
  const scratches: HcScratch[] = [];
  afterEach(() => {
    for (const s of scaffolds.splice(0)) s.cleanup();
    for (const s of scratches.splice(0)) s.cleanup();
  });

  it.each([true, false])("seats receive no parent identity and retain configuration with herdr-app present=%s", async (herdrPresent) => {
    // The parent identity and the configuration are handed to the daemon on purpose (childEnv): the scaffold's base env passes
    // only its allow-list (workspaces-o9o.66), and this test is about what the DAEMON does with them.
    const scaffold = prepareHermeticEnv({
      baseEnv: { HOME: process.env["HOME"], PATH: process.env["PATH"], TERM: "xterm" },
      childEnv: { ...PARENT_SESSION, ...CONFIGURATION },
    });
    scaffolds.push(scaffold);
    const scaffoldPath = scaffold.env["PATH"];
    if (scaffoldPath === undefined) throw new Error("scaffold PATH missing");
    if (herdrPresent) {
      // The scaffold root itself is outside the helper's keepUnder exception; it must be shimmed.
      writeFileSync(join(scaffold.root, "herdr-app"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
      scaffold.env["PATH"] = `${scaffold.root}:${scaffoldPath}`;
    } else {
      scaffold.env["PATH"] = pathWithoutHerdrApp(scaffold.env["PATH"], scaffold.root);
    }
    expect(herdrAppDirsOn(scaffold.env["PATH"]).length > 0).toBe(herdrPresent);
    const scratch = startHcScratch();
    scratches.push(scratch);
    const environOf = (pid: number): Record<string, string> | null => {
      const environ = `/proc/${String(pid)}/environ`;
      return existsSync(environ) ? parseEnv(readFileSync(environ, "utf8"), "\0") : null;
    };
    const staged = stageTopologyRoot(join(HERE, "fixtures", "scenarios", "topo-stub-baton.yaml"), join(scaffold.root, "topology"));

    // The seat's terminal starts as the daemon's SHELL, run as a login shell, and the agent then replaces it in the same process (OF-200), so the process
    // read below inherits whatever that login shell exported. A host's /etc/profile (Sparky's /etc/profile.d puts /usr/local/cuda/bin and /opt/bin on
    // PATH) would be read as the daemon's own PATH. This login shell reads no profile, so the PATH below is exactly what the daemon handed the terminal.
    const plainLoginShell = join(scaffold.root, "plain-login-shell");
    writeFileSync(plainLoginShell, '#!/bin/sh\n[ "$1" = "-l" ] && shift\nexec /bin/sh "$@"\n');
    chmodSync(plainLoginShell, 0o755);

    // The daemon's environment (the scaffold's) carries the parent identity; the core's does not, the daemon is the only way it gets in.
    const daemon = await spawnScenarioDaemon({ ...scaffold, env: { ...scaffold.env, SHELL: plainLoginShell, HC_SOCKET: scratch.socketPath } }, { rigBin });
    try {
      expect(herdrAppDirsOn(daemon.readEnv["PATH"])).toEqual([]);
      const up = await runRig(["up", staged.topologyPath, "--json", "--yes"], daemon.readEnv, rigBin, 120_000);
      expect(up.code).toBe(0);

      // What each seat's process was actually given, where the OS exposes it.
      const { terminals } = await scratch.client().call<{ terminals: { pid?: number | null; labels: Record<string, string> }[] }>("terminal.list", {});
      const seatTerminals = terminals.filter((t) => (t.labels[SEAT_LABEL] ?? "").includes("scn-baton"));
      expect(seatTerminals.length).toBeGreaterThan(0);
      const seen = seatTerminals.map((t) => (t.pid ? environOf(t.pid) : null)).filter((env): env is Record<string, string> => env !== null);
      if (process.platform === "linux") expect(seen.length).toBe(seatTerminals.length);

      for (const env of seen) {
        expect(Object.keys(env).filter((k) => k in PARENT_SESSION && k !== "BEADS_ACTOR")).toEqual([]);
        expect(env["BEADS_ACTOR"]).toBe(env["OPENRIG_SESSION_NAME"]);
        expect(env["BEADS_ACTOR"]).not.toBe(PARENT_SESSION["BEADS_ACTOR"]);
        expect(env).toMatchObject({
          ...CONFIGURATION,
          HOME: scaffold.home,
          OPENRIG_HOME: scaffold.openrigHome,
        });
        // The scenario helper may shim the daemon PATH; the seat inherits that actual PATH behind the paired CLI.
        const daemonPath = daemon.readEnv["PATH"];
        if (daemonPath === undefined) throw new Error("daemon PATH missing");
        expect(env["PATH"]).toBe(`${scaffold.openrigHome}/rig-bin:${daemonPath}`);
        // The core's names are the core's own: a seat must not be told it is a terminal of some other core.
        expect(Object.keys(env).filter((k) => k === "HC_SOCKET")).toEqual([]);
      }
    } finally {
      await runRig(["down", "scn-baton", "--json", "--force"], daemon.readEnv, rigBin, 60_000).catch(() => { return; });
      await daemon.stop().catch(() => { return; });
    }
  }, 300_000);
});
