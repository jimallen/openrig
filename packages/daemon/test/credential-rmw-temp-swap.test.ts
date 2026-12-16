// workspaces-ct2: the shared guarded writer's rename moves whatever is at its temp name, so a name swapped in there after the exclusive
// create used to land at the target while the write reported ok. One row per caller class, through the real node:fs bindings: the adapter
// entry points (rewriteGuardedFile: the CLI's host bindings and Codex seat registry, the Claude and Codex adapters' config writes;
// writeReplacing) and a domain module binding its own ops (the Slack connector config). Real files in a private temp folder; only the
// swap is simulated, at the moment the temp file is created.
import * as nodePath from "node:path";
import * as os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const swap = vi.hoisted(() => ({ victim: "", fired: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const isGuardedTemp = (file: unknown): file is string => typeof file === "string" && /\.openrig-\d+-[0-9a-z]+\.tmp$/.test(file);
  const openSync = ((file: import("node:fs").PathLike, flags: import("node:fs").OpenMode, mode?: import("node:fs").Mode | null) => {
    const fd = real.openSync(file, flags, mode);
    const exclusive = typeof flags === "number" && (flags & real.constants.O_CREAT) !== 0 && (flags & real.constants.O_EXCL) !== 0;
    if (swap.victim && exclusive && isGuardedTemp(file)) {
      // The attacker's move: the temp file just created is swapped for a link to an outside file.
      real.unlinkSync(file);
      real.symlinkSync(swap.victim, file);
      swap.fired += 1;
    }
    return fd;
  }) as typeof real.openSync;
  return { ...real, default: { ...real, openSync }, openSync };
});

import * as fs from "node:fs";
import { rewriteGuardedFile, writeReplacing } from "../src/adapters/guarded-rewrite.js";
import { HOST_BINDINGS_POLICY } from "../src/domain/credential-file.js";
import { DEFAULT_CONFIG, saveConfig } from "../src/adapters/node-slack-config-files.js";

let tmp: string;
let victim: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "ct2-swap-")));
  victim = nodePath.join(tmp, "victim.txt");
  fs.writeFileSync(victim, "keep me\n", { mode: 0o600 });
  fs.chmodSync(victim, 0o600);
});
afterEach(() => {
  swap.victim = "";
  swap.fired = 0;
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** The victim is untouched and the swapped-in link is left where it landed (OpenRig did not make it, so it does not delete it). */
function expectVictimUntouchedAndLinkLeft(target: string): void {
  expect(swap.fired).toBe(1);
  expect(fs.readFileSync(victim, "utf-8")).toBe("keep me\n");
  expect(fs.lstatSync(victim).mode & 0o777).toBe(0o600);
  expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
}

describe("a temp name swapped after the exclusive create is reported, per caller class (workspaces-ct2)", () => {
  it("adapter rewriteGuardedFile (CLI host bindings and seat registry, Claude and Codex config writes): refused as swapped_during_write", () => {
    const file = nodePath.join(tmp, "host-bindings.json");
    fs.writeFileSync(file, "{}\n", { mode: 0o644 });
    swap.victim = victim;
    const result = rewriteGuardedFile(file, HOST_BINDINGS_POLICY, () => "{\"version\":1}\n", { own: true });
    swap.victim = "";
    expect(result).toMatchObject({ ok: false, problem: "swapped_during_write" });
    expect(JSON.stringify(result)).toContain("host-bindings.json");
    expectVictimUntouchedAndLinkLeft(file);
  });

  it("adapter writeReplacing: throws, naming the target", () => {
    const file = nodePath.join(tmp, "profile.config.toml");
    swap.victim = victim;
    expect(() => { writeReplacing(file, "model = \"x\"\n", 0o600); }).toThrow(/profile\.config\.toml.*replaced while it was written/);
    swap.victim = "";
    expectVictimUntouchedAndLinkLeft(file);
  });

  it("a domain module binding its own ops (saveConfig, the Slack connector config): the save fails, naming the file", () => {
    swap.victim = victim;
    expect(() => saveConfig({ ...DEFAULT_CONFIG }, tmp)).toThrow(/not saved: .*slack-connector\.json.*replaced while it was written/);
    swap.victim = "";
    expectVictimUntouchedAndLinkLeft(nodePath.join(tmp, "slack-connector.json"));
  });

  it("positive control: unarmed, the same three writes succeed and leave regular files", () => {
    const file = nodePath.join(tmp, "host-bindings.json");
    expect(rewriteGuardedFile(file, HOST_BINDINGS_POLICY, () => "{\"version\":1}\n", { own: true, createMode: 0o644 })).toMatchObject({ ok: true, written: true });
    writeReplacing(nodePath.join(tmp, "profile.config.toml"), "model = \"x\"\n", 0o600);
    const saved = saveConfig({ ...DEFAULT_CONFIG }, tmp);
    for (const p of [file, nodePath.join(tmp, "profile.config.toml"), saved]) expect(fs.lstatSync(p).isFile()).toBe(true);
    expect(swap.fired).toBe(0);
  });
});
