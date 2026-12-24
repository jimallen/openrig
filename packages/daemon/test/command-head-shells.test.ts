// What a shell runs, asked of the shells of this host: every form is run for real, and runsProgram must say the same.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runsProgram } from "../src/domain/command-head.js";

const LETTERS = Array.from("abcdefghjkmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ");
/** The options that change what is run, one by one, as a word or a word and its value. -i and -l are left out: they read the files of the host and its terminal. */
const OPTIONS: readonly (readonly string[])[] = [
  ["-c"], ["-s"], ["+s"], ["-n"], ["+n"], ["-D"], ["-b"], ["-x"], ["-cs"], ["-"], ["--"], ["-xo", "noglob"], ["-o", "noexec"], ["+o", "noexec"], ["-o", "stdin"], ["+o", "stdin"],
];
/** The others, each alone and beside -c. */
const OTHERS: readonly (readonly string[])[] = [
  ["+c"], ["+D"], ["+e"], ["-ec"], ["-sc"], ["-o", "noglob"], ["+o", "noglob"], ["-co", "noglob"], ["-onoglob"], ["-O", "extglob"], ["+O", "extglob"],
  ["-o", "exec"], ["+o", "exec"], ["-o", "SH_IN_STDIN"], ["-o", "no_exec"], ["--norc"], ["-norc"], ["--posix"], ["--rcfile", "/dev/null"], ["--help"], ["--version"],
  ["--dump-strings"], ["--emulate", "sh"], ["--xtrace"], ["--no-exec"], ["--shinstdin"], ["--no-shinstdin"],
];
/** Every two of the first, also with -c between them; the others and every letter before, after and joined to -c. */
const FORMS: readonly (readonly string[])[] = [
  ["claude"], ["run", "claude"], ["-c", "run", "claude"], ["-s", "-c", "run", "claude"], ["-c", "claude", "-s"], ["-c", "claude", "x"],
  ["-c", "--", "-x", "claude"], ["--", "-x", "claude"], ["-euo", "pipefail", "-c", "claude"], ["-oo", "noglob", "errexit", "-c", "claude"],
  ...OPTIONS.flatMap((first) => OPTIONS.map((second) => [...first, ...second, "claude"])),
  ...OPTIONS.flatMap((first) => OPTIONS.map((second) => [...first, "-c", ...second, "claude"])),
  ...[...OPTIONS, ...OTHERS].flatMap((option) => [[...option, "claude"], [...option, "-c", "claude"], ["-c", ...option, "claude"]]),
  ...LETTERS.flatMap((x) => ["-", "+"].flatMap((sign) => [[sign + x, "claude"], [sign + x, "-c", "claude"], ["-c" + x, "claude"]])),
];
const isClaude = (word: string): boolean => path.basename(word) === "claude";

let folder = "";
beforeAll(() => {
  folder = mkdtempSync(path.join(tmpdir(), "command-head-shells-"));
  // -x and run are programs too, so that a shell that runs one of them ends well and is not taken for one that refused its options.
  for (const [name, says] of [["claude", "RAN"], ["run", "other"], ["-x", "other"]] as const) writeFileSync(path.join(folder, name), `echo ${says}\n`, { mode: 0o755 });
});
afterAll(() => { rmSync(folder, { recursive: true, force: true }); });

const options = () => ({ cwd: folder, env: { PATH: folder + ":/usr/bin:/bin", HOME: folder, ZDOTDIR: folder, TERM: "dumb" }, encoding: "utf8" as const, input: "", timeout: 10_000 });
const SHELLS = {
  bash: (args: readonly string[]) => spawnSync("bash", args, options()),
  dash: (args: readonly string[]) => spawnSync("dash", args, options()),
  zsh: (args: readonly string[]) => spawnSync("zsh", args, options()),
};
const HERE = { bash: existsSync("/bin/bash"), dash: existsSync("/bin/dash"), zsh: existsSync("/bin/zsh") };

describe("the program a shell runs", () => {
  for (const shell of ["bash", "dash", "zsh"] as const) {
    it.skipIf(!HERE[shell])(`is the one ${shell} itself runs, for every form of its options`, () => {
      const wrong: string[] = [];
      const count = { ran: 0, not: 0, refused: 0 };
      for (const args of FORMS) {
        const { status, stdout, error } = SHELLS[shell](args);
        expect(error).toBeUndefined();
        const ran = stdout.split("\n").includes("RAN");
        // A shell that refuses its options is gone at once, and no process has such a line.
        if (!ran && status !== 0) { count.refused += 1; continue; }
        count[ran ? "ran" : "not"] += 1;
        const line = [shell, ...args].join(" ");
        if (runsProgram(line, isClaude) !== ran) wrong.push(`${ran ? "missed" : "not run"}: ${line}`);
      }
      expect(wrong).toEqual([]);
      expect(count.ran).toBeGreaterThan(200);
      expect(count.not).toBeGreaterThan(80);
    }, 180_000);
  }

  // The same for a host without these shells.
  it.each(["bash", "dash", "zsh", "sh"])("is found for %s with -s and -c in any order", (shell) => {
    for (const given of ["-s -c", "-c -s", "-sc", "-cs", "-x -s -c", "-c -x -s", "-s -c --"]) expect([given, runsProgram(`${shell} ${given} claude`, isClaude)]).toEqual([given, true]);
    for (const given of ["-s", "-s --", "-s -c run", "-n -c"]) expect([given, runsProgram(`${shell} ${given} claude`, isClaude)]).toEqual([given, false]);
  });
});
