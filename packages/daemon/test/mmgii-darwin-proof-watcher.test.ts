// workspaces-mmgii: macOS proof-source watcher (darwinTreeWatch).
// Runs with nodeSourceTreeWatcher("darwin") explicitly so the same proof executes on both macOS and Linux CI.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeOwnedTemp, removeOwnedTemp } from "../src/adapters/owned-temp.js";
import { nodeSourceTreeWatcher } from "../src/adapters/proof-source-watcher.js";
import { watchProofSources } from "../src/domain/proof/source-watch.js";
import type { EventBus } from "../src/domain/event-bus.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import { stubOf } from "./helpers/tmux-stub.js";

describe("workspaces-mmgii: darwin proof-source tree watcher", () => {
  const dirs: string[] = [];
  const open: { close(): void }[] = [];

  const makeDir = (prefix: string): string => {
    const d = makeOwnedTemp(path.join(os.tmpdir(), prefix));
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    for (const w of open.splice(0)) w.close();
    for (const d of dirs.splice(0)) removeOwnedTemp(d);
  });

  it("observes in-place edits, atomic replacements (re-armed on new inode), new files, new subdirs, and deletes", async () => {
    const root = makeDir("mmgii-rec-");
    const sub = path.join(root, "missions", "m1");
    fs.mkdirSync(sub, { recursive: true });
    const mission = path.join(sub, "mission.yaml");
    fs.writeFileSync(mission, "status: open\n");

    const seen: (string | null)[] = [];
    const errors: Error[] = [];
    const w = nodeSourceTreeWatcher("darwin").watch(root, { recursive: true }, (f) => seen.push(f), (e) => errors.push(e));
    open.push(w);

    // 1. In-place edit on existing nested file
    fs.writeFileSync(mission, "status: active\n");
    await expect.poll(() => seen.some((f) => f === path.join("missions", "m1", "mission.yaml")), { timeout: 2_000 }).toBe(true);
    seen.length = 0;

    // 2. First atomic replacement (new inode)
    const tmp1 = path.join(sub, "mission.yaml.tmp1");
    fs.writeFileSync(tmp1, "status: draft\n");
    fs.renameSync(tmp1, mission);
    await expect.poll(() => seen.some((f) => f === path.join("missions", "m1", "mission.yaml")), { timeout: 2_000 }).toBe(true);
    seen.length = 0;

    // 3. Second edit after atomic replacement (proves watcher re-armed on the new inode)
    fs.writeFileSync(mission, "status: done\n");
    await expect.poll(() => seen.some((f) => f === path.join("missions", "m1", "mission.yaml")), { timeout: 2_000 }).toBe(true);
    seen.length = 0;

    // 4. New subdirectory + new file inside it
    const sliceDir = path.join(sub, "slices", "01-alpha");
    fs.mkdirSync(sliceDir, { recursive: true });
    const sliceFile = path.join(sliceDir, "slice.yaml");
    fs.writeFileSync(sliceFile, "kind: slice\n");
    await expect.poll(() => seen.some((f) => f === path.join("missions", "m1", "slices", "01-alpha", "slice.yaml")), { timeout: 2_000 }).toBe(true);
    seen.length = 0;

    // 5. Edit to newly created file + delete
    fs.writeFileSync(sliceFile, "kind: slice\nstate: ready\n");
    await expect.poll(() => seen.some((f) => f === path.join("missions", "m1", "slices", "01-alpha", "slice.yaml")), { timeout: 2_000 }).toBe(true);
    seen.length = 0;

    fs.unlinkSync(sliceFile);
    await expect.poll(() => seen.some((f) => f === path.join("missions", "m1", "slices", "01-alpha", "slice.yaml")), { timeout: 2_000 }).toBe(true);
    expect(errors).toEqual([]);
  });

  it("recursive=false observes direct files and ignores edits inside child directories", async () => {
    const root = makeDir("mmgii-nonrec-");
    const child = path.join(root, "work");
    fs.mkdirSync(child);
    const policy = path.join(root, "project.yaml");
    const nested = path.join(child, "nested.yaml");
    fs.writeFileSync(policy, "v: 1\n");
    fs.writeFileSync(nested, "v: 1\n");

    const seen: (string | null)[] = [];
    const w = nodeSourceTreeWatcher("darwin").watch(root, { recursive: false }, (f) => seen.push(f), () => { return; });
    open.push(w);

    // Negative control: nested file edit must not emit for recursive=false
    fs.writeFileSync(nested, "v: 2\n");
    await new Promise((r) => setTimeout(r, 350));
    expect(seen).toEqual([]);

    // Positive control: direct file edit emits "project.yaml"
    fs.writeFileSync(policy, "v: 2\n");
    await expect.poll(() => seen.includes("project.yaml"), { timeout: 2_000 }).toBe(true);
  });

  it("handles multiple simultaneous watches and consecutive open/close cycles cleanly", async () => {
    const root = makeDir("mmgii-multi-");
    const work = path.join(root, "work");
    fs.mkdirSync(work);
    const top = path.join(root, "project.yaml");
    const inner = path.join(work, "mission.yaml");
    fs.writeFileSync(top, "v: 0\n");
    fs.writeFileSync(inner, "v: 0\n");

    for (let cycle = 1; cycle <= 4; cycle++) {
      const topSeen: (string | null)[] = [];
      const innerSeen: (string | null)[] = [];
      const w1 = nodeSourceTreeWatcher("darwin").watch(work, { recursive: true }, (f) => innerSeen.push(f), () => { return; });
      const w2 = nodeSourceTreeWatcher("darwin").watch(root, { recursive: false }, (f) => topSeen.push(f), () => { return; });
      try {
        fs.writeFileSync(top, `v: ${String(cycle)}\n`);
        fs.writeFileSync(inner, `v: ${String(cycle)}\n`);
        await expect.poll(() => topSeen.includes("project.yaml"), { timeout: 2_000 }).toBe(true);
        await expect.poll(() => innerSeen.includes("mission.yaml"), { timeout: 2_000 }).toBe(true);
      } finally {
        w1.close();
        w2.close();
      }
    }
  });

  it("observes symlink target edits and retargets without descending symlinked directories", async () => {
    const outer = makeDir("mmgii-sym-outer-");
    const watched = makeDir("mmgii-sym-root-");
    const targetA = path.join(outer, "a.yaml");
    const targetB = path.join(outer, "b.yaml");
    const linkedDir = path.join(outer, "ext-dir");
    fs.writeFileSync(targetA, "a: 1\n");
    fs.writeFileSync(targetB, "b: 1\n");
    fs.mkdirSync(linkedDir);
    fs.symlinkSync(targetA, path.join(watched, "link.yaml"));
    fs.symlinkSync(linkedDir, path.join(watched, "dir-link"));

    const seen: (string | null)[] = [];
    const w = nodeSourceTreeWatcher("darwin").watch(watched, { recursive: true }, (f) => seen.push(f), () => { return; });
    open.push(w);

    // Negative control: creating a file inside a symlinked directory is not descended
    fs.writeFileSync(path.join(linkedDir, "inside.yaml"), "x: 1\n");
    await new Promise((r) => setTimeout(r, 350));
    expect(seen.some((f) => f !== null && f.includes("inside.yaml"))).toBe(false);
    seen.length = 0;

    // Positive control 1: editing symlink target file fires for link.yaml
    fs.writeFileSync(targetA, "a: 2\n");
    await expect.poll(() => seen.includes("link.yaml"), { timeout: 2_000 }).toBe(true);
    seen.length = 0;

    // Positive control 2: retargeting symlink fires for link.yaml
    fs.unlinkSync(path.join(watched, "link.yaml"));
    fs.symlinkSync(targetB, path.join(watched, "link.yaml"));
    await expect.poll(() => seen.includes("link.yaml"), { timeout: 2_000 }).toBe(true);
  });

  it("fails closed visibly when root is missing at arm time or removed while watching, and keeps o9o.134 unverified observation", async () => {
    const base = makeDir("mmgii-failclosed-");
    const missing = path.join(base, "does-not-exist", "missions");
    const events: unknown[] = [];
    const bus = stubOf<EventBus>({ emit: (e) => { events.push(e); return stubOf<PersistedEvent>({}); } });

    // Missing root fails closed at arm time
    const dead = watchProofSources(missing, () => { return; }, bus, { watcher: nodeSourceTreeWatcher("darwin") });
    open.push(dead);
    expect(dead.observation().state).toBe("unavailable");
    expect(dead.observation().cause).toMatch(/^the file watch could not be armed:/);

    // Live root keeps o9o.134 unverified watching state, then flips unavailable if root disappears
    const liveWorkspace = makeOwnedTemp(path.join(os.tmpdir(), "mmgii-live-ws-"));
    const liveMissions = path.join(liveWorkspace, "missions");
    fs.mkdirSync(liveMissions, { recursive: true });
    const live = watchProofSources(liveMissions, () => { return; }, bus, { watcher: nodeSourceTreeWatcher("darwin") });
    open.push(live);
    expect(live.observation()).toMatchObject({ state: "watching", verified: false });
    expect(live.observation().cause).toMatch(/^no kernel evidence of the watch/);

    removeOwnedTemp(liveWorkspace);
    await expect.poll(() => live.observation().state, { timeout: 2_000 }).toBe("unavailable");
    expect(live.observation().cause).toMatch(/^the file watcher failed:/);
  });

  it("N1: an armFile fs.watch callback error tears down all watches and the poll timer and reports onError once", async () => {
    const countOpenFds = (): number => {
      let n = 0;
      for (let fd = 0; fd < 512; fd += 1) {
        try { fs.fstatSync(fd); n += 1; } catch { /* closed */ }
      }
      return n;
    };

    const root = makeDir("mmgii-n1-cb-err-");
    const sub = path.join(root, "sub");
    fs.mkdirSync(sub);
    const fileA = path.join(sub, "a.yaml");
    const fileB = path.join(root, "b.yaml");
    fs.writeFileSync(fileA, "a: 1\n");
    fs.writeFileSync(fileB, "b: 1\n");

    const seen: (string | null)[] = [];
    const errors: Error[] = [];
    const fdsBefore = countOpenFds();
    const fd = fs.openSync(fileA, "r+");
    let fdClosed = false;
    try {
      const w = nodeSourceTreeWatcher("darwin").watch(root, { recursive: true }, (f) => seen.push(f), (e) => errors.push(e));
      open.push(w);

      // Lock sub so armFile's fs.watch callback hits real kernel EACCES on lstatSync(fileA)
      fs.chmodSync(sub, 0o000);
      fs.writeSync(fd, "a: 2\n");
      fs.closeSync(fd);
      fdClosed = true;

      await expect.poll(() => errors.length, { timeout: 2_000 }).toBe(1);
      expect(errors[0]?.message).toMatch(/EACCES|could not stat/);

      // Sibling watcher (fileB) and pollTimer must both be torn down: editing fileB and waiting past the 200ms poll interval
      // must produce zero onChange events and zero additional onError callbacks, with zero leaked watch FDs.
      fs.writeFileSync(fileB, "b: 2\n");
      await new Promise((r) => setTimeout(r, 350));
      expect(errors).toHaveLength(1);
      expect(seen).toEqual([]);
      await expect.poll(() => countOpenFds(), { timeout: 2_000 }).toBeLessThanOrEqual(fdsBefore);
    } finally {
      if (!fdClosed) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      try { fs.chmodSync(sub, 0o700); } catch { /* ignore */ }
    }
  });
});
