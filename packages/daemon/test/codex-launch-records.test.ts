// workspaces-hsx5w: the record a Codex launch shell writes about itself, run by a real /bin/sh over a made-up process table, and its reader.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { launchRecordCommand, NodeCodexLaunchRecords, parseLaunchRecord, recordedLaunch } from "../src/adapters/codex-launch-records.js";
import { nodeProcCwdsIo } from "../src/adapters/linux-proc-cwds.js";
import { must } from "./helpers/must.js";
import { RECORD_BOOT, RECORD_START, recorderOverFakeProc } from "./helpers/launch-record-shell.js";

const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function scratch(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "launch-records-")));
  roots.push(root);
  return root;
}
const sh = (cwd: string, script: string): string => execFileSync("/bin/sh", ["-c", script], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const STAT = ["20", "(a (b) c)", "S", "10", ...Array.from({ length: 17 }, () => "0"), "777", "0"].join(" ");

describe("the record a launch shell writes", () => {
  it("names that shell, its start, the boot and the real directory it stands in", () => {
    const root = scratch();
    const real = path.join(root, "a 'quoted' dir"), link = path.join(root, "link"), file = path.join(root, "it's a record");
    fs.mkdirSync(real);
    fs.symlinkSync(real, link);
    const recorder = recorderOverFakeProc(path.join(root, "proc"), () => file);
    const pid = Number(sh(root, "cd " + link + "\n" + recorder.command("s") + "\necho $$").trim());
    expect(parseLaunchRecord(fs.readFileSync(file, "utf8"))).toEqual({ pid, startTicks: RECORD_START, bootId: RECORD_BOOT, cwd: real });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(root).filter((name) => name.startsWith("it's a record"))).toEqual(["it's a record"]);
  });
  it("leaves the shell as it was: its umask, its names and its status", () => {
    const root = scratch();
    const words = recorderOverFakeProc(path.join(root, "proc"), () => path.join(root, "record")).command("s");
    expect(sh(root, "umask 022; s=1 b=2 d=3\n" + words + "\necho $? $s $b $d $(umask)").trim()).toMatch(/^0 1 2 3 0*22$/);
  });
  it.each([["no process table", "absent", "record"], ["no folder to write in", "proc", "absent/record"]])("is silent and stops nothing where there is %s", (_name, proc, file) => {
    const root = scratch();
    recorderOverFakeProc(path.join(root, "proc"), () => "");
    const words = launchRecordCommand(path.join(root, file), path.join(root, proc));
    const out = sh(root, "exec 2>&1; mkdir -p proc/$$; echo '" + STAT + "' >proc/$$/stat\n" + words + "\necho started $?");
    expect(out).toBe("started 0\n");
    expect(fs.existsSync(path.join(root, file))).toBe(false);
  });
});

describe("reading a record back", () => {
  it("takes the whole directory name, line breaks included", () => {
    expect(parseLaunchRecord([STAT, "boot", "/a", "b", ""].join("\n"))).toEqual({ pid: 20, startTicks: "777", bootId: "boot", cwd: "/a\nb" });
  });
  it.each([
    ["empty", ""], ["cut before the directory", STAT + "\nboot\n"], ["cut inside the directory", STAT + "\nboot\n/a"], ["without a boot", STAT + "\n\n/a\n"],
    ["without a start", "20 (sh) S 10\nboot\n/a\n"], ["without a process", "x\nboot\n/a\n"], ["with a relative directory", STAT + "\nboot\na\n"],
  ])("refuses one that is %s", (_name, text) => {
    expect(parseLaunchRecord(text)).toBeNull();
  });
});

describe("the records of an OpenRig home", () => {
  it("keeps one file per seat in a private folder and reads back only whole records", async () => {
    const home = path.join(scratch(), "home");
    const records = new NodeCodexLaunchRecords(home);
    expect(await records.read()).toEqual([]);
    const words = records.command("impl@rig");
    const folder = path.join(home, must(fs.readdirSync(home)[0]));
    expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
    expect(words).toContain(path.join(folder, "impl@rig"));
    fs.writeFileSync(path.join(folder, "impl@rig"), STAT + "\nboot\n/seat\n");
    fs.writeFileSync(path.join(folder, "other@rig"), STAT + "\nboot\n");
    fs.mkdirSync(path.join(folder, "a-folder"));
    const kept = [{ pid: 20, startTicks: "777", bootId: "boot", cwd: "/seat" }];
    expect(await records.read()).toEqual(kept);
    // The survey of gc and of the sweep reads the same home.
    vi.stubEnv("OPENRIG_HOME", home);
    expect(await nodeProcCwdsIo().launchRecords?.()).toEqual(kept);
  });
  it("asks for no record when its folder cannot be made, and the launch goes on", () => {
    const home = path.join(scratch(), "home");
    fs.writeFileSync(home, "");
    expect(recordedLaunch(new NodeCodexLaunchRecords(home), "s", "codex")).toBe("codex");
    expect(recordedLaunch(undefined, "s", "codex")).toBe("codex");
  });
});
