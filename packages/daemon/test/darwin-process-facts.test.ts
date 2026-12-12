// workspaces-dsco: the macOS reader of a running Codex's cwd, Codex home and executable, on fixture lsof and ps output (the shapes named in
// darwin-process-facts.ts). Every unread or ambiguous value refuses (null); a home holding a space refuses within the
// bound the adapter's header names (its residuals are named there).
import { describe, expect, it } from "vitest";
import { parseDarwinEnvironment, readDarwinProcessFacts, type DarwinProcessFactsIo } from "../src/adapters/darwin-process-facts.js";
import { defaultInPlaceRestartIo } from "../src/adapters/node-in-place-restart-io.js";
import type { CommandRun } from "../src/adapters/darwin-lsof-cwds.js";
import { UNAVAILABLE_HOME_RESOLVER } from "../src/domain/codex-thread-id.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";

const PID = 4242;
const COMMAND = "codex --no-daemon -s danger-full-access -a never";
const ENV = "TERM=xterm-256color HOME=/Users/jim CODEX_HOME=/Users/jim/.openrig/seats/impl/codex OPENAI_API_KEY=sk-x SHELL=/bin/zsh";
const ok = (stdout: string): CommandRun => ({ code: 0, stdout, stderr: "", error: null });

interface Fixture { command?: CommandRun; environment?: CommandRun; lsof?: CommandRun; exe?: string | null }
function io(f: Fixture = {}, calls: string[] = []): DarwinProcessFactsIo {
  return {
    run: (command, args) => {
      calls.push(`${command} ${args.join(" ")}`);
      if (command === "lsof") return Promise.resolve(f.lsof ?? ok(`p${PID}\nfcwd\nn/Users/jim/work\n`));
      return Promise.resolve(args.includes("-E") ? f.environment ?? ok(`${COMMAND} ${ENV}\n`) : f.command ?? ok(`${COMMAND}\n`));
    },
    executablePath: () => Promise.resolve(f.exe === undefined ? "/opt/homebrew/bin/codex" : f.exe),
  };
}

describe("workspaces-dsco: a running Codex's facts on macOS", () => {
  it("reads the cwd from lsof, CODEX_HOME and HOME from the exec-time environment, the executable, and API-key names only", async () => {
    const calls: string[] = [];
    expect(await readDarwinProcessFacts(PID, io({}, calls))).toEqual({
      cwd: "/Users/jim/work", exe: "/opt/homebrew/bin/codex",
      env: { HOME: "/Users/jim", CODEX_HOME: "/Users/jim/.openrig/seats/impl/codex" }, apiKeyEnvNames: ["OPENAI_API_KEY"],
    });
    expect(calls).toEqual([
      `ps -ww -o command= -p ${PID}`,
      `ps -E -ww -o command= -p ${PID}`,
      `lsof -a -p ${PID} -d cwd -Fpn`,
    ]);
  });

  it("keeps facts when only the executable is unread (it feeds the nullable sameExecutable)", async () => {
    expect(await readDarwinProcessFacts(PID, io({ exe: null }))).toMatchObject({ cwd: "/Users/jim/work", exe: null });
  });

  it("reads CODEX_HOME and HOME followed by upper-case names, underscores and digits included, and by the end", async () => {
    const environment = ok(`${COMMAND} HOME=/Users/jim __CF_USER_TEXT_ENCODING=0x1F5 CODEX_HOME=/Users/jim/.codex\n`);
    expect(await readDarwinProcessFacts(PID, io({ environment }))).toMatchObject({ env: { HOME: "/Users/jim", CODEX_HOME: "/Users/jim/.codex" } });
    const keyed = ok(`${COMMAND} HOME=/Users/jim OPENAI_API_KEY=sk X9_Y=1 CODEX_HOME=/Users/jim/.codex\n`);
    expect(await readDarwinProcessFacts(PID, io({ environment: keyed }))).toMatchObject({ apiKeyEnvNames: ["OPENAI_API_KEY"] });
  });

  it("reads a value of another variable that holds a space without touching CODEX_HOME or HOME", async () => {
    const environment = ok(`${COMMAND} PS1=a b c HOME=/Users/jim CODEX_HOME=/Users/jim/.codex\n`);
    expect(await readDarwinProcessFacts(PID, io({ environment }))).toMatchObject({ env: { HOME: "/Users/jim", CODEX_HOME: "/Users/jim/.codex" } });
  });

  it.each<[string, Fixture]>([
    ["HOME holds a space (a macOS home folder can)", { environment: ok(`${COMMAND} HOME=/Users/Jim Allen CODEX_HOME=/Users/x/.codex\n`) }],
    ["CODEX_HOME holds a space", { environment: ok(`${COMMAND} HOME=/Users/jim CODEX_HOME=/Users/jim/My Seats/codex\n`) }],
    ["CODEX_HOME holds a space and ends the environment", { environment: ok(`${COMMAND} HOME=/Users/jim CODEX_HOME=/Volumes/Seat Disk/codex\n`) }],
    // verify-sec F1: a space followed by an entry-shaped word of another case; each read cut short before the bound.
    ["CODEX_HOME holds a space followed by a lower-case entry-shaped word", { environment: ok(`${COMMAND} HOME=/Users/jim CODEX_HOME=/Users/jim/codex home=2\n`) }],
    ["HOME holds a space followed by a lower-case entry-shaped word", { environment: ok(`${COMMAND} HOME=/Users/jim/My a=b CODEX_HOME=/Users/x/.codex\n`) }],
    ["CODEX_HOME holds a space followed by an entry-shaped word with more after it, ending the environment", { environment: ok(`${COMMAND} HOME=/Users/jim CODEX_HOME=/Volumes/Seat x=1/codex\n`) }],
    ["an API-key value holds a space followed by a mixed-case entry-shaped word", { environment: ok(`${COMMAND} HOME=/Users/jim OPENAI_API_KEY=sk Xy=1\n`) }],
    ["an API-key value holds a space", { environment: ok(`${COMMAND} HOME=/Users/jim OPENAI_API_KEY=sk x\n`) }],
    ["a name appears twice", { environment: ok(`${COMMAND} HOME=/Users/jim HOME=/Users/other\n`) }],
    ["the command line is not an exact prefix (a pid reused between the two reads)", { command: ok("codex resume aaa\n"), environment: ok("codex resume bbb HOME=/Users/jim\n") }],
    ["no environment is shown (another uid's process)", { environment: ok(`${COMMAND}\n`) }],
    ["the environment does not start with an entry", { environment: ok(`${COMMAND} stray HOME=/Users/jim\n`) }],
    ["ps without -E fails (the process is gone)", { command: { code: 1, stdout: "", stderr: "", error: null } }],
    ["ps with -E fails", { environment: { code: 1, stdout: "", stderr: "", error: null } }],
    ["ps times out", { environment: { code: null, stdout: "", stderr: "", error: "inspection-timeout" } }],
    ["the command line is empty", { command: ok("\n") }],
    ["lsof fails", { lsof: { code: 1, stdout: "", stderr: "", error: null } }],
    ["lsof times out", { lsof: { code: null, stdout: "", stderr: "", error: "inspection-timeout" } }],
    ["lsof names no cwd", { lsof: ok(`p${PID}\nfcwd\n`) }],
    ["lsof names a relative cwd", { lsof: ok(`p${PID}\nfcwd\nnwork\n`) }],
    ["lsof answers for another pid", { lsof: ok(`p1\nfcwd\nn/Users/jim/work\n`) }],
    ["lsof answers for two pids", { lsof: ok(`p${PID}\nfcwd\nn/Users/jim/work\np1\nfcwd\nn/\n`) }],
    ["lsof prints a line that is not a field", { lsof: ok(`p${PID}\n\nn/Users/jim/work\n`) }],
    ["lsof exits non-zero though it printed a cwd", { lsof: { code: 1, stdout: `p${PID}\nfcwd\nn/Users/jim/work\n`, stderr: "", error: null } }],
    ["ps -E exits non-zero though it printed an environment", { environment: { code: 1, stdout: `${COMMAND} ${ENV}\n`, stderr: "", error: null } }],
    ["ps exits non-zero though it printed the command line", { command: { code: 1, stdout: `${COMMAND}\n`, stderr: "", error: null } }],
    ["the command line is empty though ps -E shows an environment", { command: ok("\n"), environment: ok(" HOME=/Users/jim\n") }],
    ["ps prints more than one line", { command: ok("codex\nother\n"), environment: ok("codex\nother HOME=/Users/jim\n") }],
  ])("refuses (null) when %s", async (_what, fixture) => {
    expect(await readDarwinProcessFacts(PID, io(fixture))).toBeNull();
  });

  it("refuses a pid that is not a positive integer without running anything", async () => {
    const calls: string[] = [];
    for (const pid of [0, -1, 1.5, Number.NaN]) expect(await readDarwinProcessFacts(pid, io({}, calls))).toBeNull();
    expect(calls).toEqual([]);
  });

  it("names API-key variables that hold a value, sorted, and never one that is empty", () => {
    expect(parseDarwinEnvironment("codex", "codex OPENAI_API_KEY=a CODEX_API_KEY=b")?.apiKeyEnvNames).toEqual(["CODEX_API_KEY", "OPENAI_API_KEY"]);
    expect(parseDarwinEnvironment("codex", "codex OPENAI_API_KEY= HOME=/Users/jim")?.apiKeyEnvNames).toEqual([]);
  });

  it("parses the environment only past the exact command line, so an argument is never an entry", () => {
    expect(parseDarwinEnvironment("codex -c HOME=/argv", "codex -c HOME=/argv HOME=/Users/jim")).toEqual({ env: { HOME: "/Users/jim" }, apiKeyEnvNames: [] });
  });
});

describe("workspaces-dsco: the platform switch", () => {
  const never: DarwinProcessFactsIo = { run: () => { throw new Error("darwin reader used"); }, executablePath: () => { throw new Error("darwin reader used"); } };

  it("macOS reads through the darwin reader", async () => {
    const restart = defaultInPlaceRestartIo(fixedHostEnvironment(), UNAVAILABLE_HOME_RESOLVER, { platform: "darwin", darwin: io() });
    expect(await restart.readProcess(PID)).toMatchObject({ cwd: "/Users/jim/work", env: { CODEX_HOME: "/Users/jim/.openrig/seats/impl/codex" } });
  });

  it("with no platform given, the running platform's reader answers (the /proc reader on Linux)", async () => {
    const self = await defaultInPlaceRestartIo(fixedHostEnvironment(), UNAVAILABLE_HOME_RESOLVER).readProcess(process.pid);
    if (process.platform === "linux" || process.platform === "darwin") expect(self?.cwd).toBe(process.cwd());
    else expect(self).toBeNull();
  });

  it("Linux keeps the /proc reader and never asks lsof or ps", async () => {
    const restart = defaultInPlaceRestartIo(fixedHostEnvironment(), UNAVAILABLE_HOME_RESOLVER, { platform: "linux", darwin: never });
    const self = await restart.readProcess(process.pid);
    if (process.platform === "linux") expect(self?.cwd).toBe(process.cwd());
    else expect(self).toBeNull();
  });
});
