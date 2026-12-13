// workspaces-ca02.8: a failed runtime probe (`<runtime> --version`, or the seat-runtime probe) is described once by the node
// adapter, in the domain's words. Spec preflight and runtime sighting decide on those answers; neither reads an errno, and the
// echo allow-list lives in the adapter. exec and its describer travel as one dependency (RuntimeProbeExec).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { RigSpec, RigSpecPod, RigSpecPodMember } from "../src/domain/rigspec-types.js";
import { stubOf } from "./helpers/tmux-stub.js";

const adapter = () => import("../src/adapters/node-runtime-probe-failure.js");
const preflight = () => import("../src/domain/rigspec-preflight.js");
const readiness = () => import("../src/domain/host-readiness.js");

const coded = (code: unknown, extra: Record<string, unknown> = {}) => Object.assign(new Error("private-output"), { code }, extra);
const pi = stubOf<RigSpec>({ pods: [stubOf<RigSpecPod>({ members: [stubOf<RigSpecPodMember>({ runtime: "pi" })] })] });
const src = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

describe("a failed runtime probe, described once by the node adapter", () => {
  const rows: Array<[string, unknown, { detail: string; executableMissing: boolean; noSuchProgram: boolean }]> = [
    ["ENOENT", coded("ENOENT"), { detail: "ENOENT", executableMissing: true, noSuchProgram: true }],
    ["ENOENT on a plain object", { code: "ENOENT" }, { detail: "ENOENT", executableMissing: true, noSuchProgram: true }],
    ["EACCES", coded("EACCES"), { detail: "EACCES", executableMissing: false, noSuchProgram: false }],
    ["an unknown code", coded("ESECRET"), { detail: "execution failed", executableMissing: false, noSuchProgram: false }],
    ["no code", new Error("private-output"), { detail: "execution failed", executableMissing: false, noSuchProgram: false }],
    ["a non-object", "private-output", { detail: "execution failed", executableMissing: false, noSuchProgram: false }],
    ["null", null, { detail: "execution failed", executableMissing: false, noSuchProgram: false }],
    ["an exit status with the shell's not-found output", Object.assign(new Error("x"), { status: 127, stderr: Buffer.from("sh: pi: not found") }),
      { detail: "exit status 127; executable not found on PATH", executableMissing: true, noSuchProgram: false }],
    ["ENOENT with a signal: the two readings differ, as their callers did", coded("ENOENT", { signal: "SIGTERM" }),
      { detail: "ENOENT; SIGTERM", executableMissing: false, noSuchProgram: true }],
    ["ENOENT from a working-directory lookup", coded("ENOENT", { stderr: "Error: ENOENT uv_cwd" }),
      { detail: "ENOENT; working-directory lookup failed", executableMissing: false, noSuchProgram: true }],
    ["an echoed signal only", Object.assign(new Error("x"), { signal: "SIGKILL" }), { detail: "SIGKILL", executableMissing: false, noSuchProgram: false }],
    ["an unechoed signal", Object.assign(new Error("x"), { signal: "SIGUSR1" }), { detail: "execution failed", executableMissing: false, noSuchProgram: false }],
  ];
  it.each(rows)("%s", async (_what, rejection, expected) => {
    expect((await adapter()).describeRuntimeProbeFailure(rejection)).toEqual(expected);
  });

  it("pairs a shell exec with the node describer", async () => {
    const { nodeRuntimeProbeExec, describeRuntimeProbeFailure } = await adapter();
    const run = () => Promise.resolve("");
    expect(nodeRuntimeProbeExec(run)).toEqual({ run, describeFailure: describeRuntimeProbeFailure });
  });
});

describe("spec preflight decides on the describer's answers", () => {
  const probeExec = (described: { detail: string; executableMissing: boolean }) => ({
    run: () => Promise.reject(coded("ENOENT")),
    describeFailure: () => ({ ...described, noSuchProgram: false }),
  });

  it("executableMissing picks the not-found notice, with the describer's detail", async () => {
    const warnings: string[] = [];
    expect(await (await preflight()).verifyPiRuntimeAvailable(pi, probeExec({ detail: "described", executableMissing: true }), warnings)).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining("Pi was not found on the daemon's PATH ('pi --version': described)")]);
  });

  it("a detail that reads ENOENT never decides: without executableMissing it is the version-unknown notice", async () => {
    const warnings: string[] = [];
    await (await preflight()).verifyPiRuntimeAvailable(pi, probeExec({ detail: "ENOENT", executableMissing: false }), warnings);
    expect(warnings).toEqual([expect.stringMatching(/^Pi version unknown \('pi --version' failed: ENOENT\)/)]);
  });

  it("a seat-runtime probe's failure is described by the same describer", async () => {
    const warnings: string[] = [];
    const seatProbe = () => Promise.reject(coded("EPROTO"));
    await (await preflight()).verifyPiRuntimeAvailable(pi, probeExec({ detail: "described", executableMissing: true }), warnings, seatProbe);
    expect(warnings).toEqual([expect.stringContaining("Pi was not found on the PATH of a login shell started the way a seat's is (described)")]);
  });
});

describe("runtime sighting decides on the describer's noSuchProgram", () => {
  const rejecting = (rejection: Error) => () => Promise.reject(rejection);

  it("noSuchProgram is not installed, whatever the code", async () => {
    const out = await (await readiness()).sightRuntimes(rejecting(coded("ETIMEDOUT")), () => ({ detail: "d", executableMissing: false, noSuchProgram: true }));
    expect(out.length).toBeGreaterThan(0);
    expect(out.every((r) => r.found === "" && r.unknown === undefined)).toBe(true);
  });

  it("without noSuchProgram it is unknown, even for ENOENT", async () => {
    const out = await (await readiness()).sightRuntimes(rejecting(coded("ENOENT")), () => ({ detail: "d", executableMissing: true, noSuchProgram: false }));
    expect(out.length).toBeGreaterThan(0);
    expect(out.every((r) => r.unknown === "private-output")).toBe(true);
  });
});

describe("the domain files of this slice read no platform code", () => {
  const files = ["domain/runtime-probe-failure.ts", "domain/rigspec-preflight.ts", "domain/host-readiness.ts"];
  it.each(files)("%s names no ErrnoException, no errno literal, no Buffer and no code comparison against an errno", (file) => {
    const text = src(file);
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toMatch(/ErrnoException/);
    expect(text).not.toMatch(/"E[A-Z]{3,}"|"ERR_[A-Z_]+"/);
    expect(text).not.toMatch(/\bBuffer\b/);
    expect(text).not.toMatch(/\.code\s*===?\s*"E/);
  });
  it("positive control: the adapter holds the allow-list the census looks for", () => {
    expect(src("adapters/node-runtime-probe-failure.ts")).toMatch(/"ERR_CHILD_PROCESS_STDIO_MAXBUFFER"/);
  });
});

describe("every production site wires the node pair (wiring census)", () => {
  const SITES: Array<[string, RegExp, number]> = [
    ["startup.ts", /nodeRuntimeProbeExec\(opts\?\.tmuxExec \?\? execPreflightCommand\)/g, 2],
    ["startup.ts", /preflightExec: nodeRuntimeProbeExec\(createNodePreflightExec\("bootstrap\.plan\.preflight"\)\)/g, 1],
    ["startup.ts", /describeProbeFailure: describeRuntimeProbeFailure,/g, 1],
    ["routes/rigspec.ts", /probeExec: nodeRuntimeProbeExec\(exec\),/g, 1],
  ];
  it.each(SITES)("%s wires %s", (file, pattern, count) => {
    expect(src(file).match(pattern)?.length ?? 0).toBe(count);
  });
  it("no production source outside the adapter builds a describer of its own", () => {
    const text = ["startup.ts", "routes/rigspec.ts"].map(src).join("\n");
    expect(text).not.toMatch(/describeFailure:\s*\(/);
    expect(text).not.toMatch(/describeProbeFailure:\s*\(/);
  });
});
