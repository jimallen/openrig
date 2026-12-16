// workspaces-o9o.182: the credential rule's write half (domain/credential-file.ts rewriteGuardedFileWith, bound to node:fs in
// adapters/guarded-rewrite.ts), and the Slack connector config's save through it (o9o.160's review: saveConfig wrote through a link).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rewriteGuardedFile } from "../src/adapters/guarded-rewrite.js";
import { CLAUDE_SETTINGS_POLICY, CODEX_CONFIG_POLICY, HOST_BINDINGS_POLICY, rewriteGuardedFileWith, writeReplacingWith } from "../src/domain/credential-file.js";
import { guardedFileOpsFrom } from "../src/adapters/node-credential-file-ops.js";
import { RegistryHostDirectory } from "../src/adapters/registry-host-directory.js";
import { DEFAULT_CONFIG, saveConfig } from "../src/adapters/node-slack-config-files.js";

let tmp: string;
beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "o182-write-"))); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const append = (line: string) => (current: string | null) => `${current ?? ""}${line}\n`;

describe("rewriteGuardedFile (workspaces-o9o.182)", () => {
  it("refuses a link at a file whose policy does not follow one, and changes neither the link nor its target", () => {
    const target = path.join(tmp, "target.json");
    fs.writeFileSync(target, "{}\n", { mode: 0o600 });
    const link = path.join(tmp, "settings.json");
    fs.symlinkSync(target, link);
    const result = rewriteGuardedFile(link, CLAUDE_SETTINGS_POLICY, append("x"));
    expect(result).toMatchObject({ ok: false, problem: "symlink" });
    expect(fs.readFileSync(target, "utf-8")).toBe("{}\n");
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it("refuses a dangling link and creates nothing at its far end", () => {
    const link = path.join(tmp, "config.toml");
    const far = path.join(tmp, "nowhere", "config.toml");
    fs.symlinkSync(far, link);
    // workspaces-iqdj: refused as missing (the link does not resolve), not as a link the policy follows.
    expect(rewriteGuardedFile(link, CODEX_CONFIG_POLICY, append("x"))).toMatchObject({ ok: false, problem: "missing" });
    expect(fs.existsSync(far)).toBe(false);
  });

  it("a mutate that returns null, or the same text, writes nothing (the file's inode is unchanged)", () => {
    const file = path.join(tmp, "f.toml");
    fs.writeFileSync(file, "a\n", { mode: 0o600 });
    const ino = fs.statSync(file).ino;
    expect(rewriteGuardedFile(file, CODEX_CONFIG_POLICY, () => null)).toEqual({ ok: true, written: false, path: file });
    expect(rewriteGuardedFile(file, CODEX_CONFIG_POLICY, (c) => c)).toEqual({ ok: true, written: false, path: file });
    expect(fs.statSync(file).ino).toBe(ino);
  });

  it("rewriteUnchanged writes the same text again as a fresh file (a writer that has always rewritten keeps doing so); null still writes nothing", () => {
    const file = path.join(tmp, "f.toml");
    fs.writeFileSync(file, "a\n", { mode: 0o600 });
    const ino = fs.statSync(file).ino;
    expect(rewriteGuardedFile(file, CODEX_CONFIG_POLICY, () => null, { rewriteUnchanged: true })).toEqual({ ok: true, written: false, path: file });
    expect(fs.statSync(file).ino).toBe(ino);
    expect(rewriteGuardedFile(file, CODEX_CONFIG_POLICY, (c) => c, { rewriteUnchanged: true })).toEqual({ ok: true, written: true, path: file });
    expect(fs.statSync(file).ino).not.toBe(ino);
    expect(fs.readFileSync(file, "utf-8")).toBe("a\n");
  });

  it("a mutate that throws leaves the file as it was and no temp file beside it", () => {
    const file = path.join(tmp, "f.toml");
    fs.writeFileSync(file, "a\n", { mode: 0o600 });
    expect(() => rewriteGuardedFile(file, CODEX_CONFIG_POLICY, () => { throw new Error("bad fragment"); })).toThrow("bad fragment");
    expect(fs.readFileSync(file, "utf-8")).toBe("a\n");
    expect(fs.readdirSync(tmp)).toEqual(["f.toml"]);
  });

  it("an OpenRig file (own) others can change is narrowed before it is rewritten; a new one gets createMode", () => {
    const file = path.join(tmp, "host-bindings.json");
    fs.writeFileSync(file, "{}\n");
    fs.chmodSync(file, 0o666);
    expect(rewriteGuardedFile(file, HOST_BINDINGS_POLICY, append("x"), { own: true })).toMatchObject({ ok: true, written: true });
    expect(fs.statSync(file).mode & 0o777).toBe(0o644);
    const fresh = path.join(tmp, "fresh.json");
    expect(rewriteGuardedFile(fresh, HOST_BINDINGS_POLICY, append("x"), { own: true, createMode: 0o640 })).toMatchObject({ ok: true, written: true });
    expect(fs.statSync(fresh).mode & 0o777).toBe(0o640);
  });

  it("the temp file is created exclusively and never through a link at its name (a fixed temp name, planted)", () => {
    const file = path.join(tmp, "f.toml");
    fs.writeFileSync(file, "a\n", { mode: 0o600 });
    const victim = path.join(tmp, "victim.txt");
    fs.writeFileSync(victim, "keep me\n", { mode: 0o600 });
    // The procedure's temp name with this pid and suffix: `.<name>.openrig-<pid>-<suffix>.tmp` beside the file.
    fs.symlinkSync(victim, path.join(tmp, ".f.toml.openrig-7-fixed.tmp"));
    const ops = guardedFileOpsFrom(fs, () => process.getuid?.() ?? 0, () => "fixed", () => 7);
    expect(() => rewriteGuardedFileWith(ops, file, CODEX_CONFIG_POLICY, append("x"))).toThrow();
    expect(fs.readFileSync(victim, "utf-8")).toBe("keep me\n");
    expect(fs.readFileSync(file, "utf-8")).toBe("a\n");
  });

  // verify-sec2 (o9o.182 FAIL 1): the new file's mode was taken by re-stating the PATH after the checked read, so a symlink swapped in
  // between published the replacement at the link's 0777. The mode comes from the judged descriptor now; the path is never asked again.
  it("the new file keeps the judged file's mode even when a link is swapped in at the path after the read (fd, not path)", () => {
    const file = path.join(tmp, "settings.json");
    fs.writeFileSync(file, "{}\n");
    fs.chmodSync(file, 0o640);
    const real = guardedFileOpsFrom(fs, () => process.getuid?.() ?? 0, () => "s1", () => 9);
    let reads = 0;
    const ops = {
      ...real,
      read: (fd: number, buf: Uint8Array, offset: number, length: number) => { reads++; return real.read(fd, buf, offset, length); },
      // After the content has been read, the path answers as a symbolic link (lrwxrwxrwx), as a swap would make it.
      lstatMode: (p: string) => (reads > 0 && p === file ? { mode: 0o120777, isSymbolicLink: true } : real.lstatMode(p)),
    };
    expect(rewriteGuardedFileWith(ops, file, CLAUDE_SETTINGS_POLICY, append("x"))).toMatchObject({ ok: true, written: true });
    expect(fs.statSync(file).mode & 0o7777).toBe(0o640);
  });

  it("a file of another owner is refused (the owner seam)", () => {
    const file = path.join(tmp, "f.toml");
    fs.writeFileSync(file, "a\n", { mode: 0o600 });
    expect(rewriteGuardedFile(file, CODEX_CONFIG_POLICY, append("x"), { currentUid: (process.getuid?.() ?? 0) + 1 })).toMatchObject({ ok: false, problem: "wrong_owner" });
    expect(fs.readFileSync(file, "utf-8")).toBe("a\n");
  });
});

describe("the Slack connector config is saved under the rule (workspaces-o9o.182)", () => {
  it("saveConfig never writes through a symlinked slack-connector.json: it refuses, naming the file, and the target is untouched", () => {
    const victim = path.join(tmp, "victim.json");
    fs.writeFileSync(victim, "keep me\n", { mode: 0o600 });
    fs.symlinkSync(victim, path.join(tmp, "slack-connector.json"));
    expect(() => saveConfig({ ...DEFAULT_CONFIG }, tmp)).toThrow(/slack-connector\.json.*symbolic link/);
    expect(fs.readFileSync(victim, "utf-8")).toBe("keep me\n");
  });

  it("positive control: a first save creates the file 0644 with the config, and a second save replaces it", () => {
    const p = saveConfig({ ...DEFAULT_CONFIG }, tmp);
    expect(fs.statSync(p).mode & 0o777).toBe(0o644);
    expect(JSON.parse(fs.readFileSync(p, "utf-8"))).toMatchObject({ enabled: DEFAULT_CONFIG.enabled });
    saveConfig({ ...DEFAULT_CONFIG, enabled: !DEFAULT_CONFIG.enabled }, tmp);
    expect(JSON.parse(fs.readFileSync(p, "utf-8"))).toMatchObject({ enabled: !DEFAULT_CONFIG.enabled });
  });
});

describe("the daemon reads host-bindings.json under the rule (workspaces-o9o.182)", () => {
  const REGISTRY = "hosts:\n  - id: stu\n    transport: http\n    url: http://stu.example:7433\n";
  const BINDINGS = JSON.stringify({ version: 1, bindings: { stu: { hostId: "host-learned", firstObservedAt: "", lastObservedAt: "" } } });
  it("a symlinked host-bindings.json names no host by a learned id", () => {
    const registry = path.join(tmp, "hosts.yaml");
    fs.writeFileSync(registry, REGISTRY, { mode: 0o600 });
    const planted = path.join(tmp, "planted.json");
    fs.writeFileSync(planted, BINDINGS, { mode: 0o600 });
    const bindings = path.join(tmp, "host-bindings.json");
    fs.symlinkSync(planted, bindings);
    expect(new RegistryHostDirectory({ registry, bindings }).nameFor("host-learned")).toBeNull();
  });
  it("positive control: a plain host-bindings.json of ours names the host, and one others can change is narrowed first", () => {
    const registry = path.join(tmp, "hosts.yaml");
    fs.writeFileSync(registry, REGISTRY, { mode: 0o600 });
    const bindings = path.join(tmp, "host-bindings.json");
    fs.writeFileSync(bindings, BINDINGS);
    fs.chmodSync(bindings, 0o664);
    expect(new RegistryHostDirectory({ registry, bindings }).nameFor("host-learned")).toBe("stu");
    expect(fs.statSync(bindings).mode & 0o022).toBe(0);
  });
});

// workspaces-ct2 (found on 727): the rename moves whatever is at the temp name. A name swapped in there after the exclusive create (a link to
// an outside file, or another file) used to land at the target while the write reported ok. The writer now keeps the temp file's descriptor
// open across the rename and compares its device and inode with lstat(target): a mismatch is refused and reported, the swapped entry left
// as it is (never written through, never deleted).
describe("a temp name swapped after the exclusive create is never reported as written (workspaces-ct2)", () => {
  const uid = () => process.getuid?.() ?? 0;
  /** Real ops whose createExclusive, after creating the temp file for real, swaps its name for `swapIn(name)` (the attacker's move). */
  const swapping = (swapIn: (name: string) => void) => {
    const real = guardedFileOpsFrom(fs, uid, () => "ct2", () => 2);
    let swapped = 0;
    const ops = {
      ...real,
      createExclusive: (p: string, mode: number) => {
        const fd = real.createExclusive(p, mode);
        fs.unlinkSync(p);
        swapIn(p);
        swapped += 1;
        return fd;
      },
    };
    return { ops, swapped: () => swapped };
  };
  const victimFile = () => {
    const victim = path.join(tmp, "victim.txt");
    fs.writeFileSync(victim, "keep me\n", { mode: 0o600 });
    fs.chmodSync(victim, 0o600);
    return victim;
  };

  it("rewriteGuardedFileWith: a link swapped in at the temp name is refused, not reported written; its target and the link are left as they are", () => {
    const file = path.join(tmp, "settings.json");
    fs.writeFileSync(file, "{}\n", { mode: 0o600 });
    const victim = victimFile();
    const s = swapping((name) => { fs.symlinkSync(victim, name); });
    const result = rewriteGuardedFileWith(s.ops, file, CLAUDE_SETTINGS_POLICY, append("x"));
    expect(s.swapped()).toBe(1);
    expect(result).toMatchObject({ ok: false, problem: "swapped_during_write" });
    expect(JSON.stringify(result)).toContain(file);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true); // never deleted: OpenRig did not make it
    expect(fs.readFileSync(victim, "utf-8")).toBe("keep me\n");
    expect(fs.lstatSync(victim).mode & 0o777).toBe(0o600);
  });

  it("rewriteGuardedFileWith: a regular file swapped in at the temp name is refused too (the inode is compared, not only the kind)", () => {
    const file = path.join(tmp, "config.toml");
    fs.writeFileSync(file, "a = 1\n", { mode: 0o600 });
    const s = swapping((name) => { fs.writeFileSync(name, "theirs\n", { mode: 0o600 }); });
    expect(rewriteGuardedFileWith(s.ops, file, CODEX_CONFIG_POLICY, append("b = 2"))).toMatchObject({ ok: false, problem: "swapped_during_write" });
    expect(s.swapped()).toBe(1);
    expect(fs.readFileSync(file, "utf-8")).toBe("theirs\n");
  });

  it("writeReplacingWith: a link swapped in at the temp name throws, naming the target; the link's target keeps its bytes and mode", () => {
    const file = path.join(tmp, "profile.config.toml");
    const victim = victimFile();
    const s = swapping((name) => { fs.symlinkSync(victim, name); });
    expect(() => { writeReplacingWith(s.ops, file, "model = \"x\"\n", 0o600); }).toThrow(/profile\.config\.toml.*replaced while it was written/);
    expect(s.swapped()).toBe(1);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(victim, "utf-8")).toBe("keep me\n");
    expect(fs.lstatSync(victim).mode & 0o777).toBe(0o600);
  });

  // verify-sec2 (ct2 F2): a hard link made to the temp file's inode passes the dev/ino check; the file would then have two names.
  it("a second name hard-linked to the temp file is refused as swapped_during_write after the rename; the alias is never deleted", () => {
    const file = path.join(tmp, "settings.json");
    fs.writeFileSync(file, "{}\n", { mode: 0o600 });
    const alias = path.join(tmp, "alias.json");
    const real = guardedFileOpsFrom(fs, uid, () => "ct2", () => 2);
    const ops = { ...real, createExclusive: (p: string, mode: number) => { const fd = real.createExclusive(p, mode); fs.linkSync(p, alias); return fd; } };
    expect(rewriteGuardedFileWith(ops, file, CLAUDE_SETTINGS_POLICY, append("x"))).toMatchObject({ ok: false, problem: "swapped_during_write" });
    expect(fs.lstatSync(alias).isFile()).toBe(true); // the alias stays: OpenRig did not make it
    expect(fs.lstatSync(file).nlink).toBe(2);
  });

  // Found by the ct2 FAIL-fix battery; corrected after verify-sec2's 2nd review: with the link-count check in, every plain swap leaves the
  // written file with no name (nlink 0), and a LINK swapped in is caught by the kind check first. Only this sequence needs the
  // device/inode compare: an alias keeps the written file at exactly one name while a different REGULAR file takes the temp name.
  it("an alias made to the temp file, then a different regular file at the temp name: refused by the device/inode compare alone", () => {
    const file = path.join(tmp, "settings.json");
    fs.writeFileSync(file, "{}\n", { mode: 0o600 });
    const alias = path.join(tmp, "alias.json");
    const real = guardedFileOpsFrom(fs, uid, () => "ct2", () => 2);
    const ops = { ...real, createExclusive: (p: string, mode: number) => {
      const fd = real.createExclusive(p, mode);
      fs.linkSync(p, alias); // the written file keeps one name: the alias
      fs.unlinkSync(p);
      fs.writeFileSync(p, "theirs\n", { mode: 0o600 }); // a different regular file at the temp name
      return fd;
    } };
    expect(rewriteGuardedFileWith(ops, file, CLAUDE_SETTINGS_POLICY, append("x"))).toMatchObject({ ok: false, problem: "swapped_during_write" });
    // Neither the link-count check nor the kind check can see this: both names are regular files of one name each, different inodes.
    const atAlias = fs.lstatSync(alias);
    const atTarget = fs.lstatSync(file);
    expect(atAlias.isFile() && atTarget.isFile()).toBe(true);
    expect(atAlias.nlink).toBe(1);
    expect(atTarget.nlink).toBe(1);
    expect(atAlias.ino).not.toBe(atTarget.ino);
    expect(fs.readFileSync(file, "utf-8")).toBe("theirs\n");
  });

  it("positive control: with no swap the same ops write the file in place, a regular file with the new content and the kept mode", () => {
    const file = path.join(tmp, "settings.json");
    fs.writeFileSync(file, "{}\n");
    fs.chmodSync(file, 0o640);
    const ops = guardedFileOpsFrom(fs, uid, () => "ct2", () => 2);
    expect(rewriteGuardedFileWith(ops, file, CLAUDE_SETTINGS_POLICY, append("x"))).toEqual({ ok: true, written: true, path: file });
    expect(fs.lstatSync(file).isFile()).toBe(true);
    expect(fs.readFileSync(file, "utf-8")).toBe("{}\nx\n");
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    expect(fs.readdirSync(tmp)).toEqual(["settings.json"]);
  });
});
