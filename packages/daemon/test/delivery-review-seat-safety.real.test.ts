// @gate-subprocess-targets: packages/daemon/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs, packages/daemon/src/adapters/pi-runner.ts, packages/daemon/test/helpers/delivery-daemon.ts, packages/daemon/test/helpers/delivery-relay-delay.cjs, packages/daemon/test/helpers/delivery-relay-pause.cjs, packages/daemon/test/helpers/delivery_seat.py
// Combined delivery-review split: real proof F3/F4 (absent agent, d7l slow runner start, draft) and QA F4 (lost Enter).
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HcAttach } from "../src/adapters/hc-attach.js";
import { HcInput } from "../src/adapters/hc-input.js";
import { buildPendingRunnerState, piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { fakePi } from "./helpers/fake-pi.js";
import { HC, until } from "./hc-private-core.js";
import { seedPiFixtureCredential } from "./helpers/pi-fixture-credential.js";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";
import { createDeliveryReviewHarness, RELAY, RUNNER, TOKEN, type DeliveryReviewFixture as F } from "./helpers/delivery-review-harness.js";

const here = dirname(fileURLToPath(import.meta.url));

describe.skipIf(!HC)("the combined reviews' findings, on a real daemon (seat safety and lost Enter)", () => {
  const harness = createDeliveryReviewHarness("drf");
  const { core, HOME, fixture, daemon, hopSaw, healthSays, state, agent, wait, screen, http } = harness;

  describe("real proof F3: the pump never types into a seat whose agent is not there", () => {
    it("a Pi seat at a login shell, with a sidecar still saying ready: nothing is typed, so nothing runs; the runner comes back and it arrives once", async () => {
      const s = fixture([], "pi");
      const pi = fakePi(s.dir);
      const root = join(HOME, "state", "pi");
      seedPiFixtureCredential(root, s.name, "openrouter");
      const canary = join(s.dir, "it-ran");
      mkdirSync(join(root, s.name), { recursive: true });
      writeFileSync(join(root, s.name, "runner-state.json"), JSON.stringify({ ready: true, updatedAt: new Date().toISOString(), aliveAt: new Date().toISOString(), seatGate: 1 }));
      const terminal = await core.client.call<{ address: string }>("terminal.run", { argv: ["/bin/bash", "-l"], name: s.address, cwd: s.dir, env: { PATH: `${pi.bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: join(core.root, "h"), HISTFILE: join(s.dir, "history"), TMPDIR: s.dir }, labels: { "openrig.seat": s.name }, no_parent: true, no_notify: true, outlive_parent: true });
      s.bindTerminal(terminal.address);
      await until(async () => (await core.client.call<{ foreground?: { name: string } | null }>("terminal.get", { terminal: s.address })).foreground, Boolean, "the shell");
      s.accept("m1", `touch ${canary}`);
      daemon(s);
      await hopSaw(s, "paused:agent_absent m1");
      await wait(600);
      expect(existsSync(canary)).toBe(false);
      // Every attempt so far came back paused for the absent agent: none typed anything.
      expect(new Set(s.hop().filter((l) => l.endsWith(" m1") && !l.startsWith("claimed ")))).toEqual(new Set(["paused:agent_absent m1"]));
      // Read BETWEEN two attempts. The pump re-checks a paused seat every 80 ms here (delivery-daemon.ts), and each re-check claims the attempt
      // first (attempts 1, no reason: message-store.ts claimAttempts, the write-ahead) and gives it back when the hop pauses (recordHopPause). One
      // read at a fixed time lands inside that window now and then (stu, 2026-11-13: 2 to 4 of about 180 reads in 600 ms, in 4 runs of 5), which
      // is the attempts: 1 with no reason this row once failed on.
      const row = await until(() => s.read("m1"), (r) => r["message_pause_reason"] === "agent_absent" && r["attempts"] === 0, "the row between two attempts", 5_000);
      expect(row).toMatchObject({ message_state: "attempting", attempts: 0, message_pause_reason: "agent_absent" });
      expect(await screen(s)).not.toContain("openrig-msg");

      await core.client.call("terminal.send", { terminal: s.address, // `env PATH=<fake pi>:$PATH`: a login shell rebuilds PATH from /etc/profile (macOS's path_helper puts the system dirs, and the
      // directory node lives in, ahead of the PATH the terminal was started with), so the runner would find a real `pi` before the fake.
      text: `cd ${resolve(here, "..")} && exec env PATH=${pi.bin}:$PATH node --import tsx ${RUNNER} --session-name ${s.name} --state-root ${root} --cwd ${s.dir} --launch-id l2 --no-approve --model openrouter/fixture`, force: true });
      await until(() => screen(s), (t) => t.includes("[pi-runner] READY"), "the runner back", 30_000);
      expect(readdirSync(s.dir).filter((entry) => entry.startsWith("tsx-")), "returning runner leaves the shared cache alone").toEqual([]);
      await state(s, "m1", "received", 40_000);
      expect(readFileSync(pi.effects, "utf8").split("\n").filter(Boolean)).toHaveLength(1);
      expect(existsSync(canary)).toBe(false);
    }, 120_000 * MAX_LOAD_SCALE);

    // workspaces-d7l: twice under load this row saw Pi get the message twice. Load stretches one window: the runner is the terminal's foreground
    // (so the pump counts the agent as present) for seconds before it reads its input. This holds that window open on purpose, by timing and
    // not by load: a preload with a top-level await keeps the real runner's start waiting while its argv already names it.
    it("d7l: a Pi runner in the foreground that is not yet reading its input (a slow start, held open on purpose): the message arrives once", async () => {
      const s = fixture([], "pi");
      const pi = fakePi(s.dir);
      const root = join(HOME, "state", "pi");
      seedPiFixtureCredential(root, s.name, "openrouter");
      mkdirSync(join(root, s.name), { recursive: true });
      writeFileSync(join(root, s.name, "runner-state.json"), JSON.stringify({ ready: true, updatedAt: new Date().toISOString(), aliveAt: new Date().toISOString(), seatGate: 1 }));
      const terminal = await core.client.call<{ address: string }>("terminal.run", { argv: ["/bin/bash", "-l"], name: s.address, cwd: s.dir, env: { PATH: `${pi.bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: join(core.root, "h"), HISTFILE: join(s.dir, "history"), TMPDIR: s.dir }, labels: { "openrig.seat": s.name }, no_parent: true, no_notify: true, outlive_parent: true });
      s.bindTerminal(terminal.address);
      await until(async () => (await core.client.call<{ foreground?: { name: string } | null }>("terminal.get", { terminal: s.address })).foreground, Boolean, "the shell");
      const slowStart = join(s.dir, "slow-start.mjs");
      writeFileSync(slowStart, "await new Promise((resolve) => setTimeout(resolve, 4000));\n");
      s.accept("m1", "hello from d7l");
      daemon(s);
      await hopSaw(s, "paused:agent_absent m1");
      await core.client.call("terminal.send", { terminal: s.address,
        text: `cd ${resolve(here, "..")} && exec env PATH=${pi.bin}:$PATH node --import tsx --import ${pathToFileURL(slowStart).href} ${RUNNER} --session-name ${s.name} --state-root ${root} --cwd ${s.dir} --launch-id l2 --no-approve --model openrouter/fixture`, force: true });
      await until(() => screen(s), (t) => t.includes("[pi-runner] READY"), "the runner up", 30_000);
      expect(readdirSync(s.dir).filter((entry) => entry.startsWith("tsx-")), "slow runner leaves the shared cache alone").toEqual([]);
      await state(s, "m1", "received", 40_000);
      await wait(1_500); // anything the pump typed during the held start has been read by now
      const effects = readFileSync(pi.effects, "utf8").split("\n").filter(Boolean);
      expect(effects, `effects ${JSON.stringify(effects)}; hops ${JSON.stringify(s.hop())}`).toHaveLength(1);
    }, 120_000 * MAX_LOAD_SCALE);

    // workspaces-d7l, verify-qa2: the same window on a fresh launch, reached by an ordinary send, not the pump. The launch writes its pending
    // record (buildPendingRunnerState, as PiRuntimeAdapter.launch does) and types the runner's command; the send comes while that runner is the
    // foreground and still held. Ungated, SessionTransport typed it straight into the pane (path hc), and the body and its marker arrived apart.
    it("d7l: a send through /api/transport/send while a fresh launch's runner is not yet reading its input goes to the pump, and arrives once", async () => {
      const s = fixture([], "pi");
      const pi = fakePi(s.dir);
      const root = join(HOME, "state", "pi");
      seedPiFixtureCredential(root, s.name, "openrouter");
      mkdirSync(join(root, s.name), { recursive: true });
      writeFileSync(piSeatPaths(root, s.name).runnerStatePath, JSON.stringify(buildPendingRunnerState("l2", new Date().toISOString(), null)));
      const terminal = await core.client.call<{ address: string }>("terminal.run", { argv: ["/bin/bash", "-l"], name: s.address, cwd: s.dir, env: { PATH: `${pi.bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: join(core.root, "h"), HISTFILE: join(s.dir, "history"), TMPDIR: s.dir }, labels: { "openrig.seat": s.name }, no_parent: true, no_notify: true, outlive_parent: true });
      s.bindTerminal(terminal.address);
      await until(async () => (await core.client.call<{ foreground?: { name: string } | null }>("terminal.get", { terminal: s.address })).foreground, Boolean, "the shell");
      const slowStart = join(s.dir, "slow-start.mjs");
      const release = join(s.dir, "release-runner");
      writeFileSync(slowStart, `import { existsSync } from "node:fs";
const deadline = Date.now() + 120_000;
while (!existsSync(${JSON.stringify(release)})) { if (Date.now() >= deadline) throw new Error("runner release timed out"); await new Promise(resolve => setTimeout(resolve, 25)); }
`);
      daemon(s); await hopSaw(s, "booted");
      await core.client.call("terminal.send", { terminal: s.address,
        text: `cd ${resolve(here, "..")} && exec env PATH=${pi.bin}:$PATH node --import tsx --import ${pathToFileURL(slowStart).href} ${RUNNER} --session-name ${s.name} --state-root ${root} --cwd ${s.dir} --launch-id l2 --no-approve --model openrouter/fixture`, force: true });
      try {
        await until(async () => (await core.client.call<{ foreground?: { argv: string[] } | null }>("terminal.get", { terminal: s.address })).foreground?.argv,
          (argv) => !!argv && argv.includes(RUNNER) && argv.includes("--session-name") && argv[argv.indexOf("--session-name") + 1] === s.name
            && argv.includes("--launch-id") && argv[argv.indexOf("--launch-id") + 1] === "l2", "the runner in the foreground", 10_000);
        expect(await screen(s)).not.toContain("[pi-runner] READY");
        const res = http(s, "/api/transport/send", { session: s.name, text: "hello via transport" });
        expect(res.status, res.text).toBe(200);
        expect(JSON.parse(res.text), res.text).toMatchObject({ reason: "handed_to_pump" });
      } finally {
        writeFileSync(release, "release\n");
      }
      await until(() => screen(s), (t) => t.includes("[pi-runner] READY"), "the runner up", 30_000);
      expect(readdirSync(s.dir).filter((entry) => entry.startsWith("tsx-")), "transport runner leaves the shared cache alone").toEqual([]);
      const effects = () => readFileSync(pi.effects, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string);
      await until(effects, (e) => e.length > 0, "the message at Pi", 40_000);
      await wait(1_500); // anything typed during the held start has been read by now
      expect(effects(), `hops ${JSON.stringify(s.hop())}`).toHaveLength(1);
      expect(effects()[0]).toContain("hello via transport");
    }, 120_000 * MAX_LOAD_SCALE);

    // The launch `hc-input.ts` types for a sourced seat: `( . cmd )`, so the agent runs inside a forked subshell, whose argv is the login shell's.
    // Live seats on Sparky show this: claude pgid 2149701 tpgid 2149701, under a zsh of that pid, under the login zsh.
    const shellSeat = async (s: F, shell: string, runtime: string) => {
      writeFileSync(join(core.root, "h", ".zshrc"), "");  // an empty HOME gets zsh's new-user install screen on Linux, not a prompt
      const seatEnv = { PATH: `${dirname(HC)}:/usr/bin:/bin`, HOME: join(core.root, "h"), OPENRIG_SESSION_NAME: s.name, OPENRIG_RUNTIME: runtime, OPENRIG_HOME: HOME, OPENRIG_NODE_ID: s.nodeId, OPENRIG_URL: `http://127.0.0.1:${String(s.qport)}`, OPENRIG_ACTIVITY_HOOK_TOKEN: TOKEN };
      const terminal = await core.client.call<{ address: string }>("terminal.run", { argv: [shell, "-l"], name: s.address, cwd: s.dir, env: seatEnv, labels: { "openrig.seat": s.name }, no_parent: true, no_notify: true, outlive_parent: true });
      s.bindTerminal(terminal.address);
      await until(async () => (await core.client.call<{ foreground?: { name: string } | null }>("terminal.get", { terminal: s.address })).foreground, Boolean, "the shell");
      await wait(400);
    };
    const agentCommand = (s: F, runtime: string, name: string) => `exec -a ${name} /usr/bin/python3 -I ${runtime === "codex" ? harness.CODEX_SEAT : harness.CLAUDE_SEAT} ${s.dir} ${RELAY} ${process.execPath} ${runtime}`;

    for (const shell of ["/bin/bash", "/bin/zsh"]) {
      it(`a healthy Claude launched sourced under ${shell}: hc reads the shell, the agent is in the foreground group, and the paste goes`, async () => {
        const s = fixture([], "claude-code");
        await shellSeat(s, shell, "claude-code");
        // No `exec` in the subshell, as a non-managed launch has none: `:` keeps it from turning the last command into one.
        // The macOS python3 shim drops an `exec -a` name, so the group gets a process that really is called claude.
        const named = join(s.dir, "claude");
        spawnSync("/bin/ln", ["-s", "/bin/sleep", named]);
        s.flag("launch.sh", `${named} 600 &\n${agentCommand(s, "claude-code", "claude").replace("exec -a claude ", "")}\n:\n`);
        await core.client.call("terminal.send", { terminal: s.address, text: `( . ${join(s.dir, "launch.sh")} )`, force: true });
        await until(async () => (await core.client.call<{ text: string }>("terminal.read", { terminal: s.address })).text, (t) => t.includes("❯"), "the agent's composer");
        const seat = await until(() => core.client.call<{ pid: number; foreground?: { pid: number; name: string; argv: string[] } | null }>("terminal.get", { terminal: s.address }), (t) => t.foreground?.pid !== t.pid, "the subshell to lead the foreground", 8_000);
        expect(seat.foreground?.argv).toEqual([shell, "-l"]);  // the shape QA measured, and Sparky's live seats show: the leader's argv says shell
        s.accept("m1"); daemon(s);
        await state(s, "m1", "received", 30_000);
        await until(() => agent(s, "m1"), (l) => l.length > 0, "the agent's copy");
        expect(agent(s, "m1")).toHaveLength(1);
      }, 70_000 * MAX_LOAD_SCALE);
    }

    it("a bare prompt with the agent backgrounded is still a bare prompt: nothing is typed", async () => {
      const s = fixture([], "claude-code");
      await shellSeat(s, "/bin/bash", "claude-code");
      mkdirSync(s.gateDir, { recursive: true }); writeFileSync(join(s.gateDir, "gate.json"), JSON.stringify({ version: 1 }));
      s.flag("hold");
      s.flag("launch.sh", `( ${agentCommand(s, "claude-code", "claude")} ) </dev/null >/dev/null 2>&1 &\n`);
      const named = join(s.dir, "claude");
      spawnSync("/bin/ln", ["-s", "/bin/sleep", named]);
      s.flag("launch.sh", `( ${named} 600 ) </dev/null >/dev/null 2>&1 &\n`);
      await core.client.call("terminal.send", { terminal: s.address, text: `. ${join(s.dir, "launch.sh")}`, force: true });
      await wait(800);
      const canary = join(s.dir, "it-ran");
      s.accept("m1", `touch ${canary}`);
      daemon(s);
      await hopSaw(s, "paused:agent_absent m1");
      await until(() => s.read("m1"), (r) => r["message_pause_reason"] === "agent_absent" && r["attempts"] === 0, "the pause on the row");
      await wait(400);
      expect(existsSync(canary)).toBe(false);
    }, 60_000 * MAX_LOAD_SCALE);

    it("health names a seat with no agent at once, not after 15 minutes", async () => {
      const s = fixture([], "codex");
      await shellSeat(s, "/bin/bash", "codex");
      mkdirSync(s.gateDir, { recursive: true }); writeFileSync(join(s.gateDir, "gate.json"), JSON.stringify({ version: 1 }));
      s.accept("m1"); daemon(s);
      await hopSaw(s, "paused:agent_absent m1");
      await hopSaw(s, "booted");
      await healthSays(s, "its agent is not running");
    }, 50_000 * MAX_LOAD_SCALE);

    it("a Codex seat back at its login shell: nothing is typed", async () => {
      const s = fixture();
      const terminal = await core.client.call<{ address: string }>("terminal.run", { argv: ["/bin/bash", "-l"], name: s.address, cwd: s.dir, env: { PATH: "/usr/bin:/bin", HOME: join(core.root, "h"), PS1: "\u203a " }, labels: { "openrig.seat": s.name }, no_parent: true, no_notify: true, outlive_parent: true });
      s.bindTerminal(terminal.address);
      await until(async () => (await core.client.call<{ foreground?: { name: string } | null }>("terminal.get", { terminal: s.address })).foreground, Boolean, "the shell");
      mkdirSync(s.gateDir, { recursive: true }); writeFileSync(join(s.gateDir, "gate.json"), JSON.stringify({ version: 1 }));
      const canary = join(s.dir, "it-ran");
      s.accept("m1", `touch ${canary}`);
      daemon(s);
      await hopSaw(s, "paused:agent_absent m1");
      await wait(400);
      expect(existsSync(canary)).toBe(false);
    }, 60_000 * MAX_LOAD_SCALE);
  });

  describe("real proof F4: a draft shows on rig health at once", () => {
    it("/api/health names the draft while the row is minutes old, and the message goes when it clears", async () => {
      const s = fixture(); await s.launch();
      expect(await new HcInput(core.client, new HcAttach(core.socketPath)).sendText(s.name, "half a thought", undefined, { bracketed: false })).toMatchObject({ ok: true });
      await until(() => screen(s), (t) => t.includes("half a thought"), "the draft");
      s.accept("m1"); daemon(s);
      await hopSaw(s, "paused:draft m1");
      await hopSaw(s, "booted");
      await healthSays(s, "wait behind a draft");
      await core.client.call("terminal.keys", { terminal: s.address, keys: ["ctrl+u"] });
      await state(s, "m1", "received", 30_000);
    }, 70_000 * MAX_LOAD_SCALE);
  });

  describe("QA F4: a lost Enter never needs a person, whatever the body looks like", () => {
    for (const [name, body] of [["a blank line", "para one\n\npara two"], ["a line with ' · '", "From: a@b\nSent: 11-01 · gen 12345678\n---\nhello"], ["an unindented look", "one\n\n\nthree\n\n· four"]] as const) {
      it(`Codex, a body with ${name}: Enter alone`, async () => {
        const s = fixture(["lose-enter"]); await s.launch();
        s.accept("m1", body); daemon(s);
        await state(s, "m1", "received");
        await until(() => agent(s, "m1"), (l) => l.length > 0, "the agent's copy");
        expect(agent(s, "m1")).toHaveLength(1);
        expect(s.log().filter((l) => l.startsWith("dropped"))).toEqual([]);
      }, 40_000 * MAX_LOAD_SCALE);
    }
  });
});
