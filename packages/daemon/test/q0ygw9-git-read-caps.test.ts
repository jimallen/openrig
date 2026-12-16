// workspaces-q0ygw.9a: every per-call cap of the git reader refuses with git_budget_exceeded just past its limit and
// reads just inside it: object size (loose and packed), delta-chain depth, repository bytes read, and the deadline
// (an injected clock, so no test waits on wall time).
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runConfinedGitRead } from "../src/adapters/confined-repository-files.js";
import { GitReadError, ObjectId, inflateBounded, parseLooseObject, type ZlibInflater } from "../src/domain/code-mode-exec/git-read/git-objects.js";
import { applyDelta } from "../src/domain/code-mode-exec/git-read/packs.js";
import { Repository } from "../src/domain/code-mode-exec/git-read/repository.js";
import { dirRepositoryFiles, makeFixtureRepo, testBudget, versionedText, type FixtureRepo } from "./helpers/git-read-fixture.js";
import { nodeZlibInflater } from "../src/adapters/node-zlib-inflater.js";

// ws.gitRead reads only on Linux: it reads directories through /proc/self/fd and refuses everywhere else (Jim, 2026-12-16; the
// macOS route is workspaces-xhgb1). Describes that drive the real reader run only on Linux, NOT RUN elsewhere (never-skip allow-list);
// the off-Linux refusal is pinned in an ungated describe.
const ON_LINUX = process.platform === "linux";

function outcome(run: () => unknown): string {
  try {
    run();
    return "ok";
  } catch (error) {
    if (error instanceof GitReadError) return error.code;
    throw error;
  }
}

const BIG_BYTES = 20_000;

/** A history with one large blob and a long delta chain of one file (git repack --depth gives the chain). */
function buildHistory(repo: FixtureRepo): void {
  let when = 1_700_200_000;
  repo.write("big.bin", Buffer.alloc(BIG_BYTES, 0x41));
  for (let v = 0; v < 30; v++) {
    repo.write("chain.txt", versionedText(400, v));
    repo.commit(`version ${String(v)}`, (when += 60));
  }
}

interface PackEntry {
  readonly id: string;
  readonly depth: number;
}

/** Each delta entry of the pack with its chain depth, from git's own verify-pack. */
function deltaEntries(repo: FixtureRepo): PackEntry[] {
  const pack = path.join(repo.gitDir, "objects", "pack");
  const idx = readdirSync(pack).filter((name) => name.endsWith(".idx"));
  if (idx.length !== 1) throw new Error(`expected one pack after repack, found ${String(idx.length)}`);
  const out = repo.git(["verify-pack", "-v", path.join(pack, idx[0] ?? "")]);
  const entries: PackEntry[] = [];
  for (const line of out.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length === 7 && fields[0] !== undefined && fields[5] !== undefined) entries.push({ id: fields[0], depth: Number(fields[5]) });
  }
  return entries;
}

describe.runIf(ON_LINUX)("q0ygw.9a git reader caps", () => {
  let repo: FixtureRepo;
  beforeAll(() => {
    repo = makeFixtureRepo();
    buildHistory(repo);
  });
  afterAll(() => repo.cleanup());

  it("refuses a loose object over maxObjectBytes and reads it at the limit", () => {
    const show = (max: number): string => outcome(() => runConfinedGitRead(repo.root, ["show", "HEAD:big.bin"], { limits: { maxObjectBytes: max } }));
    expect(show(BIG_BYTES - 1)).toBe("git_budget_exceeded");
    expect(show(BIG_BYTES)).toBe("ok");
  });

  it("refuses a run past maxBytesRead and reads within it", () => {
    const log = (max: number): string => outcome(() => runConfinedGitRead(repo.root, ["log", "-p"], { limits: { maxBytesRead: max } }));
    expect(log(4_096)).toBe("git_budget_exceeded");
    expect(log(64 * 1024 * 1024)).toBe("ok");
  });

  it("refuses an index over maxBytesRead for ls-files and reads it at its size", () => {
    const size = statSync(path.join(repo.gitDir, "index")).size;
    const list = (max: number): string => outcome(() => runConfinedGitRead(repo.root, ["ls-files"], { limits: { maxBytesRead: max } }));
    expect(list(size - 1)).toBe("git_budget_exceeded");
    expect(list(size)).toBe("ok");
  });

  it("refuses a read that outlasts timeoutMs on the injected clock, and reads on a stopped clock", () => {
    let tick = 0;
    const moving = (): number => (tick += 1);
    expect(outcome(() => runConfinedGitRead(repo.root, ["log", "-p"], { now: moving, limits: { timeoutMs: 20 } }))).toBe("git_budget_exceeded");
    expect(tick).toBeGreaterThan(20);
    expect(outcome(() => runConfinedGitRead(repo.root, ["log", "-p"], { now: () => 1_000, limits: { timeoutMs: 20 } }))).toBe("ok");
  });

  describe("packed", () => {
    let deepest: PackEntry;
    beforeAll(() => {
      repo.git(["repack", "-a", "-d", "-f", "-q", "--depth=50", "--window=50"]);
      const entries = deltaEntries(repo);
      deepest = entries.reduce((a, b) => (b.depth > a.depth ? b : a), { id: "", depth: 0 });
    });

    it("the fixture has a delta chain deeper than 2 (control on git's verify-pack)", () => {
      expect(deepest.depth).toBeGreaterThan(2);
    });

    it("refuses a packed object over maxObjectBytes and reads it at the limit", () => {
      const show = (max: number): string => outcome(() => runConfinedGitRead(repo.root, ["show", "HEAD:big.bin"], { limits: { maxObjectBytes: max } }));
      expect(show(BIG_BYTES - 1)).toBe("git_budget_exceeded");
      expect(show(BIG_BYTES)).toBe("ok");
    });

    it("refuses a delta chain deeper than maxDeltaDepth and reads it at the limit", () => {
      const read = (maxDeltaDepth: number): string =>
        outcome(() => {
          const repository = Repository.open(dirRepositoryFiles(repo.gitDir), testBudget({ maxDeltaDepth }), nodeZlibInflater);
          const id = ObjectId.parse(deepest.id, repository.format);
          if (id === null) throw new Error(`not an id: ${deepest.id}`);
          return repository.read(id);
        });
      expect(read(deepest.depth - 1)).toBe("git_budget_exceeded");
      expect(read(deepest.depth)).toBe("ok");
    });
  });

  // workspaces-39r49 L716 (q0ygw.9a verify-sec survivors A9 & A10): pin the memory bounds themselves, not just later size checks.
  it("A9: applyDelta refuses an oversized delta target before calling Buffer.allocUnsafe (L716)", () => {
    const encodeVarint = (n: number): number[] => {
      const bytes: number[] = [];
      let v = n;
      do {
        let byte = v & 0x7f;
        v = Math.floor(v / 128);
        if (v > 0) byte |= 0x80;
        bytes.push(byte);
      } while (v > 0);
      return bytes;
    };
    const makeCopyDelta = (baseLen: number, targetLen: number): Buffer => {
      const chunks: number[] = [...encodeVarint(baseLen), ...encodeVarint(targetLen)];
      let remaining = targetLen;
      while (remaining > 0) {
        const take = Math.min(baseLen, remaining);
        // Copy from offset 0 with 1-byte size (0x80 | 0x10 = 0x90).
        chunks.push(0x90, take);
        remaining -= take;
      }
      return Buffer.from(chunks);
    };

    const maxBytes = 64;
    const base = Buffer.alloc(maxBytes, 0x41);
    const oversizedDelta = makeCopyDelta(maxBytes, 4096);
    const atCapDelta = makeCopyDelta(maxBytes, maxBytes);

    const allocSpy = vi.spyOn(Buffer, "allocUnsafe");
    try {
      expect(outcome(() => applyDelta(base, oversizedDelta, maxBytes))).toBe("git_budget_exceeded");
      expect(allocSpy).not.toHaveBeenCalled();

      // Positive control: a delta at the exact cap allocates and produces the expected buffer.
      const atCap = applyDelta(base, atCapDelta, maxBytes);
      expect(atCap.equals(base)).toBe(true);
    } finally {
      allocSpy.mockRestore();
    }
  });

  it("A10: inflateBounded enforces maxOutputLength on zlib inflation before returning oversized output (L716)", () => {
    const maxBytes = 64;
    const oversizedStream = deflateSync(Buffer.alloc(4096, 0x41));
    expect(outcome(() => inflateBounded(nodeZlibInflater, oversizedStream, maxBytes))).toBe("git_budget_exceeded");

    // Lying loose-object header (claims 10 bytes, inflates to 4096+ bytes): must be stopped by inflateBounded's
    // maxOutputLength with git_budget_exceeded, not inflated fully into a later size-mismatch git_read_failed.
    const lyingLoose = deflateSync(Buffer.concat([Buffer.from("blob 10\0"), Buffer.alloc(4096, 0x41)]));
    expect(outcome(() => parseLooseObject(nodeZlibInflater, lyingLoose, { maxObjectBytes: maxBytes }))).toBe("git_budget_exceeded");

    // Positive control: a stream at the exact cap inflates cleanly.
    const atCap = inflateBounded(nodeZlibInflater, deflateSync(Buffer.alloc(maxBytes, 0x42)), maxBytes);
    expect(atCap.length).toBe(maxBytes);
  });

  it("G130: the node:zlib adapter refuses past the cap while inflating (over_cap, no bytes), and returns a stream at the cap", () => {
    const maxBytes = 64;
    expect(nodeZlibInflater.inflate(deflateSync(Buffer.alloc(4096, 0x41)), maxBytes)).toEqual({ kind: "over_cap" });
    expect(nodeZlibInflater.inflatePrefix(deflateSync(Buffer.alloc(4096, 0x41)), maxBytes)).toEqual({ kind: "over_cap" });
    expect(nodeZlibInflater.inflate(Buffer.from("not zlib"), maxBytes)).toEqual({ kind: "corrupt" });
    // inflatePrefix decodes a truncated stream (a sync flush), where inflate calls it corrupt.
    const truncated = deflateSync(Buffer.from("blob 3\0abc")).subarray(0, 12);
    expect(nodeZlibInflater.inflate(truncated, maxBytes).kind).toBe("corrupt");
    expect(nodeZlibInflater.inflatePrefix(truncated, maxBytes).kind).toBe("inflated");
    const atCap = nodeZlibInflater.inflate(deflateSync(Buffer.alloc(maxBytes, 0x42)), maxBytes);
    expect(atCap.kind === "inflated" ? atCap.bytes.length : -1).toBe(maxBytes);
  });

  it("G130: the cap is the domain's: an inflater that returns more than it was allowed is refused, not trusted", () => {
    const maxBytes = 64;
    const overReturning: ZlibInflater = {
      inflate: () => ({ kind: "inflated", bytes: Buffer.alloc(maxBytes + 1, 0x41) }),
      inflatePrefix: () => ({ kind: "inflated", bytes: Buffer.alloc(maxBytes + 1, 0x41) }),
    };
    expect(outcome(() => inflateBounded(overReturning, new Uint8Array(1), maxBytes))).toBe("git_budget_exceeded");
    const corrupt: ZlibInflater = { inflate: () => ({ kind: "corrupt" }), inflatePrefix: () => ({ kind: "corrupt" }) };
    expect(outcome(() => inflateBounded(corrupt, new Uint8Array(1), maxBytes))).toBe("git_read_failed");
    // Positive control: exactly the cap is returned as given.
    const exact: ZlibInflater = { inflate: () => ({ kind: "inflated", bytes: Buffer.alloc(maxBytes, 0x42) }), inflatePrefix: () => ({ kind: "over_cap" }) };
    expect(inflateBounded(exact, new Uint8Array(1), maxBytes).length).toBe(maxBytes);
  });
});
