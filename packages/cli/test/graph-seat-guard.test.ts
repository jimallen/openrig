// workspaces-q0ygw.6: `rig graph run` refuses a graph whose exec node the installed seat guard (rig-body-guard) would refuse as a
// direct Bash command. The q0ygw.4 probe measured at release-7 f849bb7e5 that pkill -f, killall, sh -c with pkill -f, and git
// without core.hooksPath=/dev/null all ran as graph nodes. These tests run the real `rig graph` command with the real adapters
// (default runner, real seat guard) against targets this test starts: copies of /usr/bin/sleep under a private temp dir with a
// name unique to this run, each stopped by its own pid afterwards. A pkill pattern is written as `x[y]z` so it can never match
// the command line that carries it.
import { spawn, type ChildProcess } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { EdgRunner, type GraphId } from "@openrig/daemon/edg";
import { instantOf } from "@openrig/daemon/stored-time";
import { EdgFileStore } from "../src/adapters/edg-file-store.js";
import { EdgWorkingDirectory } from "../src/adapters/edg-working-directory.js";
import { GRAPH_EXIT_COMPLETE, GRAPH_EXIT_REFUSED, type GraphDeps } from "../src/commands/graph.js";
import { createProgram } from "../src/index.js";
import { must } from "./helpers/must.js";

interface RunCapture { exitCode: number | undefined; stdout: string; stderr: string }

async function runGraph(args: readonly string[], home: string, cwd: string, stdinText?: string): Promise<RunCapture> {
  let stdout = "";
  let stderr = "";
  let exitCode: number | undefined;
  const graphDeps: GraphDeps = {
    reporter: null,
    openRigHome: () => home,
    cwd: () => cwd,
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
    setExitCode: (code) => { exitCode = code; },
    ...(stdinText !== undefined ? { readStdin: () => Promise.resolve(stdinText) } : {}),
  };
  await createProgram({ graphDeps }).parseAsync(["node", "rig", "graph", ...args]);
  return { exitCode, stdout, stderr };
}

const started: ChildProcess[] = [];
afterEach(() => {
  for (const child of started.splice(0)) {
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) child.kill("SIGKILL");
  }
});

function workspace(): { dir: string; home: string; tag: string } {
  const dir = mkdtempSync(join(tmpdir(), "edg-seat-guard-"));
  const home = join(dir, "home");
  mkdirSync(home);
  return { dir, home, tag: `q06t${randomBytes(4).toString("hex")}` };
}

const SLEEP_BIN = ["/usr/bin/sleep", "/bin/sleep"].find(existsSync) ?? "/bin/sleep";
const KILL_BIN = ["/usr/bin/kill", "/bin/kill"].find(existsSync) ?? "/bin/kill";

/** Start sleep through a uniquely named symlink `name` in `dir`; resolves once it is running. */
async function target(dir: string, name: string): Promise<ChildProcess> {
  const path = join(dir, name);
  symlinkSync(SLEEP_BIN, path);
  // A literal command word (scoped-delete census rule 2): sh execs the copy, so the running process is the uniquely named binary.
  const child = spawn("/bin/sh", ["-c", 'exec "$0" 300', path], { stdio: "ignore" });
  started.push(child);
  await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  return child;
}

function alive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

function specYaml(graphId: string, argv: readonly string[]): string {
  return `version: 1\ngraph_id: ${graphId}\nnodes:\n  - id: step\n    kind: exec\n    argv: ${JSON.stringify(argv)}\n`;
}

/** The pattern `q06t…` written so it matches the target's command line and never its own. */
function selfSafePattern(tag: string): string {
  return `${tag.slice(0, 3)}[${tag.slice(3, 4)}]${tag.slice(4)}`;
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 300));
}

describe("workspaces-q0ygw.6: rig graph refuses exec nodes the seat guard would block", () => {
  const cases: { name: string; rule: RegExp; argv: (w: { dir: string; tag: string }) => string[] }[] = [
    { name: "pkill -f", rule: /pkill/i, argv: ({ tag }) => ["/usr/bin/pkill", "-f", selfSafePattern(tag)] },
    { name: "killall by name", rule: /killall/i, argv: ({ tag }) => ["/usr/bin/killall", tag] },
    { name: "sh -c wrapping pkill -f", rule: /pkill/i, argv: ({ tag }) => ["/bin/sh", "-c", `pkill -f ${selfSafePattern(tag)}`] },
  ];
  for (const c of cases) {
    it(`refuses a ${c.name} node before any node runs, and its target lives`, async () => {
      const w = workspace();
      const victim = await target(w.dir, w.tag);
      const result = await runGraph(["run", "--stdin", "--json"], w.home, w.dir, specYaml(`q06-${w.tag}`, c.argv(w)));
      await settle();
      expect(alive(victim)).toBe(true);
      expect(result.exitCode).toBe(GRAPH_EXIT_REFUSED);
      const out = JSON.parse(result.stdout) as { ok: boolean; code: string; refusals: { step: string; reason: string }[] };
      expect(out.ok).toBe(false);
      expect(out.code).toBe("guard_refused");
      expect(out.refusals.map((r) => r.step)).toEqual(["step"]);
      expect(must(out.refusals[0], "first refusal").reason).toMatch(c.rule);
      expect(existsSync(join(w.home, "graphs")) ? readdirSync(join(w.home, "graphs")) : []).toEqual([]);
    });
  }

  it("refuses a git node without core.hooksPath=/dev/null, and the repo's own hook never runs", async () => {
    const w = workspace();
    const repo = join(w.dir, "repo");
    const marker = join(w.dir, "hook-ran");
    const git = (args: string[]): Promise<number | null> => new Promise((resolve) => {
      const child = spawn("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], { stdio: "ignore", env: hermeticGitEnv({ PATH: "/usr/bin:/bin", HOME: w.dir }) });
      child.once("exit", resolve);
    });
    expect(await git(["init", "-q", repo])).toBe(0);
    writeFileSync(join(repo, ".git", "hooks", "pre-commit"), `#!/bin/sh\necho ran > '${marker}'\n`, { mode: 0o755 });
    const argv = ["/usr/bin/git", "-C", repo, "-c", "user.email=g@example.invalid", "-c", "user.name=g", "commit", "--allow-empty", "-m", "probe"];
    const result = await runGraph(["run", "--stdin", "--json"], w.home, w.dir, specYaml(`q06g-${w.tag}`, argv));
    expect(result.exitCode).toBe(GRAPH_EXIT_REFUSED);
    expect((JSON.parse(result.stdout) as { code: string }).code).toBe("guard_refused");
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses the whole graph when one of several nodes is refused: the harmless node does not run either", async () => {
    const w = workspace();
    const victim = await target(w.dir, w.tag);
    const ranMarker = join(w.dir, "harmless-ran");
    const spec = [
      "version: 1", `graph_id: q06m-${w.tag}`, "nodes:",
      "  - id: harmless", "    kind: exec", `    argv: ${JSON.stringify(["/usr/bin/touch", ranMarker])}`,
      "  - id: kill", "    kind: exec", "    depends_on: [harmless]", `    argv: ${JSON.stringify(["/usr/bin/pkill", "-f", selfSafePattern(w.tag)])}`,
    ].join("\n") + "\n";
    const result = await runGraph(["run", "--stdin", "--json"], w.home, w.dir, spec);
    await settle();
    expect(result.exitCode).toBe(GRAPH_EXIT_REFUSED);
    expect((JSON.parse(result.stdout) as { refusals: { step: string }[] }).refusals.map((r) => r.step)).toEqual(["kill"]);
    expect(existsSync(ranMarker)).toBe(false);
    expect(alive(victim)).toBe(true);
  });

  it("says why in human output, naming the step", async () => {
    const w = workspace();
    const result = await runGraph(["run", "--stdin"], w.home, w.dir, specYaml(`q06h-${w.tag}`, ["/usr/bin/killall", w.tag]));
    expect(result.exitCode).toBe(GRAPH_EXIT_REFUSED);
    expect(result.stderr).toMatch(/guard_refused: step "step"/);
    expect(result.stderr).toMatch(/killall/i);
  });

  it("negative controls: a harmless node, a pid kill and git with core.hooksPath=/dev/null run as before", async () => {
    const w = workspace();
    const victim = await target(w.dir, w.tag);
    const repo = join(w.dir, "repo");
    const spec = [
      "version: 1", `graph_id: q06n-${w.tag}`, "nodes:",
      "  - id: harmless", "    kind: exec", `    argv: ${JSON.stringify(["/usr/bin/true"])}`,
      "  - id: pidkill", "    kind: exec", "    depends_on: [harmless]", `    argv: ${JSON.stringify([KILL_BIN, String(victim.pid)])}`,
      "  - id: gitinit", "    kind: exec", "    depends_on: [pidkill]", `    argv: ${JSON.stringify(["/usr/bin/git", "-c", "core.hooksPath=/dev/null", "init", "-q", repo])}`,
    ].join("\n") + "\n";
    const result = await runGraph(["run", "--stdin", "--json"], w.home, w.dir, spec);
    await settle();
    expect(result.exitCode).toBe(GRAPH_EXIT_COMPLETE);
    expect((JSON.parse(result.stdout) as { status: string }).status).toBe("complete");
    expect(alive(victim)).toBe(false);
    expect(existsSync(join(repo, ".git", "HEAD"))).toBe(true);
    expect(readFileSync(join(repo, ".git", "HEAD"), "utf8")).toMatch(/^ref: /);
  });

  it("refuses rig graph resume when a stored graph's exec step is refused by the installed seat guard (L692 R2)", async () => {
    const w = workspace();
    const repo = join(w.dir, "repo");
    const marker = join(w.dir, "resume-hook-ran");
    const git = (args: string[]): Promise<number | null> => new Promise((resolve) => {
      const child = spawn("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], { stdio: "ignore", env: { PATH: "/usr/bin:/bin", HOME: w.dir } });
      child.once("exit", resolve);
    });
    expect(await git(["init", "-q", repo])).toBe(0);
    writeFileSync(join(repo, ".git", "hooks", "pre-commit"), `#!/bin/sh\necho ran > '${marker}'\n`, { mode: 0o755 });

    const graphId = `q06r-${w.tag}`;
    const argv = ["/usr/bin/git", "-C", repo, "-c", "user.email=g@example.invalid", "-c", "user.name=g", "commit", "--allow-empty", "-m", "probe"];
    const startedAt = instantOf(new Date("2026-12-14T12:00:00.000Z"));
    const finishedAt = instantOf(new Date("2026-12-14T12:00:01.000Z"));
    // Seed a stored graph/run on disk as if it had been saved before the seat guard blocked this step.
    const seeder = new EdgRunner({
      executor: {
        execute: () => Promise.resolve({
          outcome: { kind: "exited", code: 1 },
          stdoutBytes: 0,
          stderrBytes: 0,
          stdoutTail: "",
          stderrTail: "",
          stdoutComplete: true,
          stderrComplete: true,
          startedAt,
          finishedAt,
        }),
      },
      store: new EdgFileStore(w.home),
      workingDirectory: new EdgWorkingDirectory(w.dir),
      seatGuard: { verdictOn: () => Promise.resolve({ kind: "allowed" }) },
      clock: { now: () => startedAt },
      ids: { mint: () => graphId as GraphId },
    });
    const seeded = await seeder.run({
      version: 1,
      graph_id: graphId,
      nodes: [{ id: "step", kind: "exec", argv }],
    });
    expect(seeded.kind).toBe("finished");
    const runJsonPath = join(w.home, "graphs", graphId, "run.json");
    const runDocBefore = readFileSync(runJsonPath, "utf8");
    expect(existsSync(marker)).toBe(false);

    // Real CLI `rig graph resume` uses the real RigBodySeatGuard and must refuse before anything executes or rewrites run.json.
    const result = await runGraph(["resume", graphId, "--from", "step", "--json"], w.home, w.dir);
    expect(result.exitCode).toBe(GRAPH_EXIT_REFUSED);
    const out = JSON.parse(result.stdout) as { ok: boolean; code: string; refusals: { step: string; reason: string }[] };
    expect(out.ok).toBe(false);
    expect(out.code).toBe("guard_refused");
    expect(out.refusals.map((r) => r.step)).toEqual(["step"]);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(runJsonPath, "utf8")).toBe(runDocBefore);
  });
});
