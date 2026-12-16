// workspaces-tafm: a Pi seat twice reported that it had not run an action its own run completed. Pi's bash tool ends a command
// that outlives the model's `timeout` (or is aborted) by killing the shell's process group, and the model reads only "Command
// timed out after N seconds"; work the command already did, or handed to another process, still completes. This drives the
// whole path with real parts: the REAL runner starts a fake `pi` that records its argv, which yields the extensions a Pi seat
// starts with; then a REAL Pi agent loop (Pi's SDK, its own bash tool, its faux provider as the model, all private) loads those
// extensions and runs a command that times out after handing work off. The model must read that the work may still complete.
// It needs an installed Pi (found from the `pi` on PATH); without one it is NOT RUN, and says so.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { must } from "./helpers/must.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const RUNNER = path.join(PACKAGE_DIR, "src", "adapters", "pi-runner.ts");
const FIXTURE = path.join(PACKAGE_DIR, "test", "fixtures", "pi-faux-killed-command.mjs");
const SDK = (root: string) => path.join(root, "@earendil-works", "pi-coding-agent", "dist", "index.js");

/** The node_modules root holding Pi's SDK, from the `pi` on PATH: the managed launcher's current release, or the package the
 *  executable belongs to. Null when there is no such Pi. */
function installedPiSdkRoot(searchPath: string | undefined): string | null {
  for (const dir of (searchPath ?? "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, "pi");
    if (!fs.existsSync(candidate)) continue;
    const real = fs.realpathSync(candidate);
    const agentDir = path.dirname(path.dirname(real));
    const versionFile = path.join(agentDir, "install", "current-version");
    if (fs.existsSync(versionFile)) {
      const root = path.join(agentDir, "install", "releases", fs.readFileSync(versionFile, "utf8").trim(), "node_modules");
      if (fs.existsSync(SDK(root))) return root;
    }
    for (let up = path.dirname(real); up !== path.dirname(up); up = path.dirname(up)) {
      if (path.basename(up) === "node_modules" && fs.existsSync(SDK(up))) return up;
    }
  }
  return null;
}
const PI_SDK_ROOT = installedPiSdkRoot(process.env["PATH"]);

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

/** The `--extension` files the real runner starts a Pi child with. */
async function seatExtensions(): Promise<string[]> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tafm-runner-"));
  dirs.push(root);
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const argvFile = path.join(root, "argv.json");
  fs.writeFileSync(path.join(bin, "pi"), `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));\nsetTimeout(() => process.exit(0), 300);\n`, { mode: 0o700 });
  const env = { PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`, OPENRIG_HOME: path.join(root, "home"), HOME: root, TMPDIR: root, TSX_DISABLE_CACHE: "1" };
  const child = spawn(process.execPath, ["--import", "tsx", RUNNER, "--session-name", "s1@r", "--state-root", path.join(root, "state"), "--cwd", root, "--launch-id", "l1", "--approve"],
    { cwd: PACKAGE_DIR, env, stdio: ["ignore", "ignore", "ignore"] });
  const exited = await new Promise<number | null>((resolve) => { child.on("exit", (code) => { resolve(code); }); setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, 100_000); });
  expect(exited, "the runner started the fake pi and ended").toBe(0);
  expect(fs.readdirSync(root).filter((entry) => entry.startsWith("tsx-")), "extension discovery leaves the shared cache alone").toEqual([]);
  const argv = JSON.parse(fs.readFileSync(argvFile, "utf8")) as string[];
  return argv.flatMap((arg, i) => (arg === "--extension" && argv[i + 1] ? [must(argv[i + 1])] : []));
}

it("discovers runner extensions without populating the shared TypeScript cache", async () => {
  expect((await seatExtensions()).length).toBeGreaterThan(0);
}, 130_000);

interface TurnResult { results: { isError: boolean; text: string }[]; step1: boolean; handedOffWhenTheToolReturned: boolean; handedOffLater: boolean }

/** One real Pi turn (the fixture) with these extensions, in fresh private dirs. */
async function piTurn(sdkRoot: string, extensions: string[]): Promise<TurnResult> {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "tafm-ws-"));
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "tafm-agent-"));
  dirs.push(work, agentDir);
  const child = spawn(process.execPath, [FIXTURE, sdkRoot, work, agentDir, ...extensions],
    { cwd: work, env: { PATH: `/usr/bin${path.delimiter}/bin`, HOME: agentDir }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += String(d); });
  child.stderr.on("data", (d) => { out += String(d); });
  const exited = await new Promise<number | null>((resolve) => { child.on("exit", (code) => { resolve(code); }); setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, 60_000); });
  expect(exited, out).toBe(0);
  return JSON.parse(must(out.trim().split("\n").at(-1))) as TurnResult;
}

describe.skipIf(PI_SDK_ROOT === null)("a Pi seat whose bash command is killed by its timeout reads that the work may still complete (workspaces-tafm; NOT RUN without an installed Pi)", () => {
  it("the real runner's extensions, loaded into a real Pi turn, add the note to the timed-out result; the handed-off work completes after it", async () => {
    const extensions = await seatExtensions();
    const turn = await piTurn(must(PI_SDK_ROOT), extensions);
    // Pi's own behaviour, the defect's mechanism: killed at 1 s, step 1 done, the handed-off job finishes after the tool returned.
    expect(turn.results).toHaveLength(1);
    expect(must(turn.results[0]).isError).toBe(true);
    expect(must(turn.results[0]).text).toContain("did-step1");
    expect(must(turn.results[0]).text).toContain("Command timed out after 1 seconds");
    expect([turn.step1, turn.handedOffWhenTheToolReturned, turn.handedOffLater]).toEqual([true, false, true]);
    // What a seat's extensions add: the model is told the work may still complete, and to check before saying it did not run.
    expect(must(turn.results[0]).text).toContain("OpenRig: if the shell had started, it was killed at that point, not the work it started.");
    expect(must(turn.results[0]).text).toContain("before reporting the action as not run");
  }, 200_000);
});
