// workspaces-pocg.10.3: the seat-spec trust (readTrustedSeatSpec) reads the file system only through the PathJudgeIo it is handed.
// Its realpaths and the guarded read of the spec's bytes come from the io; the module imports no node:fs and holds no module-level
// file system, so an io that cannot read refuses and nothing falls back to the real disk.
import fs from "node:fs";
import { testSharedDocsRigsRoot } from "./helpers/host-environment.js";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PathJudgeIo } from "../src/domain/provider/codex/codex-mcp-servers.js";
import type { GuardedReadOps } from "../src/domain/credential-file.js";
import { readTrustedSeatSpec } from "../src/domain/seat-mcp-servers.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodePathJudgeIo } from "../src/adapters/node-path-judge-io.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { checkGuardedFileWith, SPEC_FILE_KIND } from "../src/domain/culture-file-guard.js";
import { PERMISSIVE_JUDGE_IO } from "./helpers/spec-source-trust.js";

const SPEC = `version: "0.2"
name: team
pods:
  - id: dev
    label: dev
    members:
      - id: impl
        agent_ref: "local:agents/impl"
        profile: default
        runtime: claude-code
        cwd: .
    edges: []
edges: []
`;

describe("workspaces-pocg.10.3: seat-spec trust reads through the io port", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "p103-")); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  const specAt = (): string => { const p = path.join(fs.realpathSync(root), "good", "rig.yaml"); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, SPEC); return p; };
  const read = (specSource: string, io: PathJudgeIo) => readTrustedSeatSpec({ recordedExactDepthRoot: testSharedDocsRigsRoot,
    specSource, rigName: "team", node: { logicalId: mintLogicalId("dev.impl"), cwd: null }, purpose: "MCP servers", trustedSpecRoots: [fs.realpathSync(root)], io,
  });
  const recording = (): { io: PathJudgeIo; realpaths: string[]; guarded: string[] } => {
    const realpaths: string[] = [];
    const guarded: string[] = [];
    const base = PERMISSIVE_JUDGE_IO.guardedRead;
    const guardedRead: GuardedReadOps = { ...base, openNoFollow: (p) => { guarded.push(p); return base.openNoFollow(p); } };
    return { io: { ...PERMISSIVE_JUDGE_IO, realpath: (p) => { realpaths.push(p); return PERMISSIVE_JUDGE_IO.realpath(p); }, guardedRead }, realpaths, guarded };
  };

  it("control: a good spec is read, and the io saw the realpath and the guarded open of that file", () => {
    const spec = specAt();
    const r = recording();
    expect(read(spec, r.io)).toMatchObject({ ok: true });
    expect(r.realpaths).toContain(spec);
    expect(r.guarded).toContain(spec);
  });

  it("an io whose realpath fails refuses the spec as unavailable: the real disk is not consulted", () => {
    const spec = specAt();
    const io: PathJudgeIo = { ...PERMISSIVE_JUDGE_IO, realpath: () => { throw Object.assign(new Error("no path"), { code: "EACCES" }); } };
    expect(read(spec, io)).toMatchObject({ ok: false });
  });

  it("an io whose guarded read cannot open refuses: the real disk is not read instead", () => {
    const spec = specAt();
    const refuse = (): never => { throw Object.assign(new Error("denied"), { code: "EACCES" }); };
    const guardedRead: GuardedReadOps = { ...PERMISSIVE_JUDGE_IO.guardedRead, openNoFollow: refuse };
    const out = read(spec, { ...PERMISSIVE_JUDGE_IO, guardedRead });
    expect(out.ok).toBe(false);
  });

  it("the node adapter binds the guarded read: it resolves and reads a real spec file", () => {
    const spec = fs.realpathSync(specAt());
    const { guardedRead } = nodePathJudgeIo(null);
    // the binding itself (verify-arch N1, M7): the adapter hands out the shared reader's ops, not a lookalike that still reads a regular file
    expect(guardedRead).toBe(nodeGuardedReadOps);
    expect(guardedRead.realpath(spec)).toBe(spec);
    const checked = checkGuardedFileWith(guardedRead, SPEC_FILE_KIND, spec, spec);
    expect(checked.ok && checked.content).toBe(SPEC);
  });

  it("seat-mcp-servers.ts imports no node:fs and holds no module-level spec files", () => {
    const text = fs.readFileSync(path.resolve(__dirname, "../src/domain/seat-mcp-servers.ts"), "utf8");
    expect(text).not.toMatch(/from\s+["'](?:node:)?fs(?:\/promises)?["']/);
    expect(text).not.toMatch(/^const\s+SEAT_SPEC_SOURCE_FILES\b/m);
    expect(text).not.toMatch(/^const\s+SPEC_GUARDED_READ\b/m);
  });
});
