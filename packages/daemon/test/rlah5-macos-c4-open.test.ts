// workspaces-rlah5: deterministic macOS C4 file-open TOCTOU pin + provenance/fail-closed checks.
// Proves that openWorkspaceFileC4 on darwin never returns outside content when a workspace dir
// or workspace root ancestor is swapped for a symlink to an outside directory, while Linux's
// /proc/self/fd branch remains unaffected, and addon tamper/load failure fails closed with 0 FD leaks.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openWorkspaceFileC4, readWorkspaceFileC4 } from "../src/adapters/code-mode-executor.js";
import {
  darwinHeldDirNativeRoot,
  loadDarwinHeldDir,
  parseDarwinAddonManifest,
} from "../src/adapters/darwin-held-dir.js";
import { makeOwnedTemp, removeOwnedTemp } from "../src/owned-temp-surface.js";

const ON_DARWIN = process.platform === "darwin";
const MARK = "RLAH5_OUTSIDE_SECRET_9f2a";

function countOpenFds(): number {
  let count = 0;
  for (let fd = 0; fd < 512; fd += 1) {
    try {
      fs.fstatSync(fd);
      count += 1;
    } catch {
      // closed
    }
  }
  return count;
}

describe("workspaces-rlah5: darwin prebuilt native addon provenance & fail-closed loader", () => {
  it("manifest.json matches in-repo C source and both prebuilt arm64 and x64 .node SHA-256 hashes", () => {
    const root = darwinHeldDirNativeRoot();
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
    const manifest = parseDarwinAddonManifest(raw);
    expect(manifest).not.toBeNull();
    if (!manifest) return;

    const srcBytes = fs.readFileSync(path.join(root, manifest.sourceFile));
    const srcHash = crypto.createHash("sha256").update(srcBytes).digest("hex");
    expect(srcHash).toBe(manifest.sourceSha256);

    for (const key of ["darwin-arm64", "darwin-x64"] as const) {
      const entry = manifest.binaries[key];
      expect(entry, `missing manifest entry for ${key}`).toBeDefined();
      if (!entry) continue;
      const binBytes = fs.readFileSync(path.join(root, entry.path));
      expect(binBytes.length).toBe(entry.bytes);
      const binHash = crypto.createHash("sha256").update(binBytes).digest("hex");
      expect(binHash).toBe(entry.sha256);
    }
  });

  it("loader refuses tampered binary (SHA-256 mismatch) and dlopen failure with 0 leaked fds", () => {
    const tmpRaw = makeOwnedTemp(path.join(os.tmpdir(), "rlah5-tamper-"));
    const tmp = fs.realpathSync.native(tmpRaw);
    try {
      const srcRoot = darwinHeldDirNativeRoot();
      const targetDir = path.join(tmp, "prebuilt", `darwin-${process.arch}`);
      fs.mkdirSync(targetDir, { recursive: true });
      fs.copyFileSync(path.join(srcRoot, "manifest.json"), path.join(tmp, "manifest.json"));
      const srcBin = path.join(srcRoot, "prebuilt", `darwin-${process.arch}`, "darwin_held_dir.node");
      const dstBin = path.join(targetDir, "darwin_held_dir.node");
      const bytes = fs.readFileSync(srcBin);
      // Flip one byte to tamper the binary while keeping byte length identical.
      const tampered = Buffer.from(bytes);
      tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
      fs.writeFileSync(dstBin, tampered);

      const fdsBefore = countOpenFds();
      let requireCalled = false;
      const loadedTampered = loadDarwinHeldDir({
        platform: "darwin",
        arch: process.arch,
        nativeRootDir: tmp,
        requireFn: () => {
          requireCalled = true;
          return {};
        },
      });
      expect(loadedTampered).toBeNull();
      expect(requireCalled).toBe(false);

      // Valid hash, but require/dlopen throws -> still fails closed (null).
      fs.writeFileSync(dstBin, bytes);
      const loadedThrow = loadDarwinHeldDir({
        platform: "darwin",
        arch: process.arch,
        nativeRootDir: tmp,
        requireFn: () => {
          throw new Error("simulated dlopen failure");
        },
      });
      expect(loadedThrow).toBeNull();

      // Non-darwin platforms never load the darwin addon.
      expect(loadDarwinHeldDir({ platform: "linux", nativeRootDir: srcRoot })).toBeNull();
      expect(loadDarwinHeldDir({ platform: "win32", nativeRootDir: srcRoot })).toBeNull();

      expect(countOpenFds()).toBe(fdsBefore);
    } finally {
      removeOwnedTemp(tmpRaw);
    }
  });

  it("openWorkspaceFileC4 fails closed on darwin when the darwin addon is unavailable (no leaky path fallback)", () => {
    const tmpRaw = makeOwnedTemp(path.join(os.tmpdir(), "rlah5-no-addon-"));
    const tmp = fs.realpathSync.native(tmpRaw);
    try {
      fs.writeFileSync(path.join(tmp, "ok.txt"), "inside\n");
      const fdsBefore = countOpenFds();
      expect(() =>
        openWorkspaceFileC4(tmp, "ok.txt", {
          platform: "darwin",
          darwinAddon: null,
        }),
      ).toThrow(/fd_verification_failed|held_directory_unsupported/);
      expect(countOpenFds()).toBe(fdsBefore);
    } finally {
      removeOwnedTemp(tmpRaw);
    }
  });

  it("Linux /proc/self/fd branch is unaffected and refuses an outside descriptor target", () => {
    const tmpRaw = makeOwnedTemp(path.join(os.tmpdir(), "rlah5-linux-"));
    const outsideRaw = makeOwnedTemp(path.join(os.tmpdir(), "rlah5-linux-out-"));
    const tmp = fs.realpathSync.native(tmpRaw);
    const outside = fs.realpathSync.native(outsideRaw);
    try {
      fs.mkdirSync(path.join(tmp, "d"));
      fs.writeFileSync(path.join(tmp, "d", "x.txt"), "inside\n");
      fs.writeFileSync(path.join(outside, "x.txt"), `${MARK}\n`);

      expect(() =>
        openWorkspaceFileC4(tmp, "d/x.txt", {
          platform: "linux",
          readlinkSync: () => path.join(outside, "x.txt"),
        }),
      ).toThrow(/fd_verification_failed/);
    } finally {
      removeOwnedTemp(tmpRaw);
      removeOwnedTemp(outsideRaw);
    }
  });
});

describe.runIf(ON_DARWIN)("workspaces-rlah5: deterministic macOS dir-swap & root-ancestor swap pins (darwin only)", () => {
  it("dir swapped to symlink(outside) before open and restored before realpathSync NEVER leaks outside content", () => {
    const rootRaw = makeOwnedTemp(path.join(os.tmpdir(), "rlah5-swap-"));
    const outsideRaw = makeOwnedTemp(path.join(os.tmpdir(), "rlah5-out-"));
    const root = fs.realpathSync.native(rootRaw);
    const outside = fs.realpathSync.native(outsideRaw);
    const d = path.join(root, "d");
    const parked = path.join(root, "d.real");
    let swapped = false;
    try {
      fs.mkdirSync(d);
      fs.writeFileSync(path.join(d, "x.txt"), "inside\n");
      fs.writeFileSync(path.join(outside, "x.txt"), `${MARK}\n`);

      // Simulate the exact TOCTOU interleaving that broke the old non-Linux branch:
      // 1) walkSafePathUnderRoot runs while d is real;
      // 2) right before openSync, swap d -> symlink(outside);
      // 3) right before realpathSync(dirname), restore d -> real!
      const origOpen = fs.openSync;
      const origRealpath = fs.realpathSync;
      const openSpy = vi.spyOn(fs, "openSync").mockImplementation((...args) => {
        if (!swapped && typeof args[0] === "string" && args[0] === path.join(d, "x.txt")) {
          fs.renameSync(d, parked);
          fs.symlinkSync(outside, d);
          swapped = true;
        }
        return origOpen(...args);
      });
      const realpathSpy = vi.spyOn(fs, "realpathSync").mockImplementation((...args) => {
        if (swapped && typeof args[0] === "string" && args[0] === d) {
          fs.unlinkSync(d);
          fs.renameSync(parked, d);
          swapped = false;
        }
        return origRealpath(...args);
      });

      try {
        const content = readWorkspaceFileC4(root, "d/x.txt");
        // Must NEVER return outside content: either returns inside content or throws a refusal.
        expect(content).not.toContain(MARK);
        expect(content).toBe("inside\n");
      } finally {
        openSpy.mockRestore();
        realpathSpy.mockRestore();
      }
    } finally {
      if (swapped) {
        try { fs.unlinkSync(d); } catch { /* ignore */ }
        try { fs.renameSync(parked, d); } catch { /* ignore */ }
      }
      removeOwnedTemp(rootRaw);
      removeOwnedTemp(outsideRaw);
    }
  });

  it("openFileAt refuses when d is swapped to symlink(outside) before open or during onHeldHook (root-ancestor swap too)", () => {
    const parentRaw = makeOwnedTemp(path.join(os.tmpdir(), "rlah5-anc-parent-"));
    const outsideRaw = makeOwnedTemp(path.join(os.tmpdir(), "rlah5-anc-out-"));
    const parent = fs.realpathSync.native(parentRaw);
    const outside = fs.realpathSync.native(outsideRaw);
    const rootHolder = path.join(parent, "holder");
    const rootHolderParked = path.join(parent, "holder.real");
    const root = path.join(rootHolder, "ws");
    const d = path.join(root, "d");
    const dParked = path.join(root, "d.real");
    try {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "x.txt"), "inside\n");
      fs.mkdirSync(path.join(outside, "ws", "d"), { recursive: true });
      fs.writeFileSync(path.join(outside, "ws", "d", "x.txt"), `${MARK}\n`);

      // 1) Swap d -> symlink(outside/ws/d) before readWorkspaceFileC4: must fail (absent/refused), never leak.
      fs.renameSync(d, dParked);
      fs.symlinkSync(path.join(outside, "ws", "d"), d);
      try {
        expect(() => readWorkspaceFileC4(root, "d/x.txt")).toThrow();
      } finally {
        fs.unlinkSync(d);
        fs.renameSync(dParked, d);
      }

      // 2) Condition 1: root-ancestor swap right inside openFileAt's held window -> F_GETPATH catches moved path!
      let caught: unknown;
      try {
        const opened = openWorkspaceFileC4(root, "d/x.txt", {
          onHeldHook: () => {
            fs.renameSync(rootHolder, rootHolderParked);
            fs.symlinkSync(outside, rootHolder);
          },
        });
        fs.closeSync(opened.fd);
      } catch (error) {
        caught = error;
      } finally {
        if (fs.existsSync(rootHolderParked)) {
          try { fs.unlinkSync(rootHolder); } catch { /* ignore */ }
          fs.renameSync(rootHolderParked, rootHolder);
        }
      }
      expect(caught).toBeInstanceOf(Error);
      expect(String(caught)).toMatch(/fd_verification_failed|directory_moved/);

      // 3) Root-ancestor swapped BEFORE openWorkspaceFileC4: root-fd F_GETPATH sees outside/ws !== holder/ws -> refused!
      fs.renameSync(rootHolder, rootHolderParked);
      fs.symlinkSync(outside, rootHolder);
      try {
        expect(() => readWorkspaceFileC4(root, "d/x.txt")).toThrow(/directory_moved|fd_verification_failed|symlink_denied|outside_workspace/);
      } finally {
        fs.unlinkSync(rootHolder);
        fs.renameSync(rootHolderParked, rootHolder);
      }
    } finally {
      removeOwnedTemp(parentRaw);
      removeOwnedTemp(outsideRaw);
    }
  });
});
