// workspaces-ca02.5 (the seat-mcp-servers remainder): the seat-spec trust reads where a spec source leads through the path-judge
// port's resolve, which answers in the domain's words (a ReadResult: read, or unreadable with `absent` and the platform's code for
// display), never by catching realpath's error and reading its errno. And the spec source files it builds for the recorded-spec judge
// no longer synthesise an ENOENT error for a missing file: that error's one reader (the judge's specNameAt) takes any throw as "no name".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PathJudgeIo } from "../src/domain/provider/codex/codex-mcp-servers.js";
import type { ReadResult } from "../src/domain/files/files-ports.js";
import { readTrustedSeatSpec } from "../src/domain/seat-mcp-servers.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { testSharedDocsRigsRoot } from "./helpers/host-environment.js";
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

describe("workspaces-ca02.5: the seat-spec trust decides on the resolve port's answer", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "ca025-")); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  const specAt = (): string => { const p = path.join(fs.realpathSync(root), "good", "rig.yaml"); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, SPEC); return p; };
  const read = (specSource: string, io: PathJudgeIo) => readTrustedSeatSpec({ recordedExactDepthRoot: testSharedDocsRigsRoot,
    specSource, rigName: "team", node: { logicalId: mintLogicalId("dev.impl"), cwd: null }, purpose: "MCP servers", trustedSpecRoots: [fs.realpathSync(root)], io,
  });
  /** The real io, except that resolve answers `answer` for the spec itself: realpath still works, so only a reader of resolve sees it. */
  const resolving = (spec: string, answer: () => ReadResult<string>): PathJudgeIo => ({
    ...PERMISSIVE_JUDGE_IO, resolve: (p) => (p === spec ? answer() : PERMISSIVE_JUDGE_IO.resolve(p)),
  });

  it("control: a resolve that reads leads to the spec, which is read", () => {
    const spec = specAt();
    expect(read(spec, resolving(spec, () => ({ kind: "read", value: spec })))).toMatchObject({ ok: true });
  });

  it.each<[string, () => ReadResult<string>, string]>([
    ["nothing there, with the platform's code", () => ({ kind: "unreadable", absent: true, code: "ENOENT", message: "no such file" }), "it could not be read (ENOENT)."],
    ["a refusal with the platform's code", () => ({ kind: "unreadable", absent: false, code: "EACCES", message: "permission denied" }), "it could not be read (EACCES)."],
    ["a refusal with no code: its message is shown", () => ({ kind: "unreadable", absent: false, message: "the resolver gave up" }), "it could not be read (the resolver gave up)."],
    ["a resolve that throws: taken as a refusal, never as the spec", () => { throw new Error("the port broke"); }, "it could not be read (the port broke)."],
  ])("refuses as unavailable when resolve answers %s", (_what, answer, detail) => {
    const spec = specAt();
    const out = read(spec, resolving(spec, answer));
    expect(out).toMatchObject({ ok: false, kind: "unavailable" });
    expect(!out.ok && out.message).toBe(`This rig's spec source ${spec} cannot be read for MCP servers: ${detail}`);
  });

  it("a recorded source the judge could not resolve stays refused when resolve then leads to it: nothing unjudged is read", () => {
    const spec = specAt();
    const io: PathJudgeIo = { ...PERMISSIVE_JUDGE_IO, realpath: (p) => { if (p === spec) throw new Error("gone while judged"); return PERMISSIVE_JUDGE_IO.realpath(p); } };
    const out = read(spec, io);
    expect(!out.ok && out.message).toBe(`This rig's spec source ${spec} cannot be read for MCP servers: it could not be resolved when it was judged.`);
  });

  it("the spec it reads is the path resolve led to", () => {
    const spec = specAt();
    const elsewhere = path.join(fs.realpathSync(root), "good", "other.yaml");
    fs.writeFileSync(elsewhere, SPEC.replace("name: team", "name: other"));
    const out = read(spec, resolving(spec, () => ({ kind: "read", value: elsewhere })));
    expect(out.ok && out.specPath).toBe(elsewhere);
  });
});

describe("workspaces-ca02.5: seat-mcp-servers reads no errno (source census)", () => {
  const ERRNO_CODE = /["'](?:E[A-Z0-9]{2,}|ERR_[A-Z0-9_]+)["']|ErrnoException/;
  const codeLines = (file: string): string[] => fs.readFileSync(path.resolve(__dirname, file), "utf8").split("\n")
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .filter((l) => ERRNO_CODE.test(l));

  it("positive control: the same census finds the node adapter's ENOENT", () => {
    expect(codeLines("../src/adapters/node-guarded-file-reader.ts").length).toBeGreaterThan(0);
  });

  it("the domain file has no errno literal or ErrnoException in code", () => {
    expect(codeLines("../src/domain/seat-mcp-servers.ts")).toEqual([]);
  });
});
