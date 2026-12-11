// workspaces-egy6.1.1 slice 2c: the contract of HostEnvironment.statePath, run against the real node adapter and the test fake. Each row is an invariant a domain caller
// relies on (restore-check-service names its state folder, host-infra declaration and transcripts folder through it). The legacy fallback is the adapter's own
// behaviour and is pinned on the real adapter only; the fake never falls back (no test reads a real folder).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNodeHostEnvironment } from "../src/adapters/node-host-environment.js";
import type { HostEnvironment } from "../src/domain/host-environment.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";

const SAVED = { HOME: process.env["HOME"], OPENRIG_HOME: process.env["OPENRIG_HOME"], RIGGED_HOME: process.env["RIGGED_HOME"] };
let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "state-path-"));
  process.env["HOME"] = scratch;
  process.env["OPENRIG_HOME"] = join(scratch, "instance");
  delete process.env["RIGGED_HOME"];
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  if (SAVED.HOME === undefined) delete process.env["HOME"]; else process.env["HOME"] = SAVED.HOME;
  if (SAVED.OPENRIG_HOME === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = SAVED.OPENRIG_HOME;
  if (SAVED.RIGGED_HOME === undefined) delete process.env["RIGGED_HOME"]; else process.env["RIGGED_HOME"] = SAVED.RIGGED_HOME;
  vi.restoreAllMocks();
  rmSync(scratch, { recursive: true, force: true });
});

const implementations: ReadonlyArray<readonly [string, () => HostEnvironment]> = [
  ["the node adapter", () => createNodeHostEnvironment(() => "tmux")],
  ["the test fake", () => fixedHostEnvironment({ openrigHome: join(scratch, "instance") })],
];

describe.each(implementations)("HostEnvironment.statePath contract: %s", (_name, make) => {
  it("a name nobody holds is a path under the OpenRig home", () => {
    const host = make();
    expect(host.statePath("transcripts")).toBe(join(host.openrigHome(), "transcripts"));
    expect(host.statePath("host-infra.json")).toBe(join(host.openrigHome(), "host-infra.json"));
  });

  it("the empty name is the OpenRig home itself", () => {
    const host = make();
    expect(host.statePath("")).toBe(host.openrigHome());
  });

  it("a name the OpenRig home holds is that path", () => {
    const host = make();
    mkdirSync(host.openrigHome(), { recursive: true });
    writeFileSync(join(host.openrigHome(), "host-infra.json"), "{}");
    expect(host.statePath("host-infra.json")).toBe(join(host.openrigHome(), "host-infra.json"));
  });
});

describe("HostEnvironment.statePath: the node adapter's legacy fallback and per-call read", () => {
  it("a name only the legacy ~/.rigged home holds is the legacy path", () => {
    mkdirSync(join(scratch, ".rigged"), { recursive: true });
    writeFileSync(join(scratch, ".rigged", "host-infra.json"), "{}");
    const host = createNodeHostEnvironment(() => "tmux");
    expect(host.statePath("host-infra.json")).toBe(join(scratch, ".rigged", "host-infra.json"));
  });

  it("when both homes hold it, the OpenRig home wins", () => {
    mkdirSync(join(scratch, ".rigged"), { recursive: true });
    mkdirSync(join(scratch, "instance"), { recursive: true });
    writeFileSync(join(scratch, ".rigged", "host-infra.json"), "{}");
    writeFileSync(join(scratch, "instance", "host-infra.json"), "{}");
    expect(createNodeHostEnvironment(() => "tmux").statePath("host-infra.json")).toBe(join(scratch, "instance", "host-infra.json"));
  });

  it("a moved OpenRig home is followed at the next call, not read once", () => {
    const host = createNodeHostEnvironment(() => "tmux");
    expect(host.statePath("transcripts")).toBe(join(scratch, "instance", "transcripts"));
    process.env["OPENRIG_HOME"] = join(scratch, "moved");
    expect(host.statePath("transcripts")).toBe(join(scratch, "moved", "transcripts"));
  });

  it("the fake never falls back to a legacy home", () => {
    mkdirSync(join(scratch, ".rigged"), { recursive: true });
    writeFileSync(join(scratch, ".rigged", "host-infra.json"), "{}");
    const host = fixedHostEnvironment({ openrigHome: join(scratch, "instance") });
    expect(host.statePath("host-infra.json")).toBe(join(scratch, "instance", "host-infra.json"));
  });
});

// workspaces-egy6.1.1 slice 2d: HostEnvironment.sharedDocsRigsRoot, the one fact settings-store, recorded-spec-source-judge, execution-view and restore-check ask the host for.
// The rows both implementations share are what a domain caller relies on (the folder is "<root>/rigs"; it is the OpenRig home's shared-docs when nothing names another).
// The override and the per-call read are the real adapter's own behaviour (the fake takes its root from its arguments and reads no environment).
describe.each(implementations)("HostEnvironment.sharedDocsRigsRoot contract: %s", (_name, make) => {
  beforeEach(() => {
    vi.stubEnv("OPENRIG_SHARED_DOCS_ROOT", undefined);
    vi.stubEnv("RIGX_SHARED_DOCS_ROOT", undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("with nothing naming another folder it is <OpenRig home>/shared-docs/rigs", () => {
    const host = make();
    expect(host.sharedDocsRigsRoot()).toBe(join(host.openrigHome(), "shared-docs", "rigs"));
  });

  it("it is a folder named rigs, an absolute path, never the home itself", () => {
    const host = make();
    expect(host.sharedDocsRigsRoot().endsWith("/rigs")).toBe(true);
    expect(host.sharedDocsRigsRoot().startsWith("/")).toBe(true);
    expect(host.sharedDocsRigsRoot()).not.toBe(host.openrigHome());
  });
});

describe("HostEnvironment.sharedDocsRigsRoot: the node adapter's override and per-call read", () => {
  beforeEach(() => {
    vi.stubEnv("OPENRIG_SHARED_DOCS_ROOT", undefined);
    vi.stubEnv("RIGX_SHARED_DOCS_ROOT", undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("OPENRIG_SHARED_DOCS_ROOT names another folder, and the rigs folder is inside it", () => {
    const named = join(scratch, "named-docs");
    vi.stubEnv("OPENRIG_SHARED_DOCS_ROOT", named);
    expect(createNodeHostEnvironment(() => "tmux").sharedDocsRigsRoot()).toBe(join(named, "rigs"));
  });

  it("a moved OpenRig home is followed at the next call, not read once", () => {
    const host = createNodeHostEnvironment(() => "tmux");
    expect(host.sharedDocsRigsRoot()).toBe(join(scratch, "instance", "shared-docs", "rigs"));
    process.env["OPENRIG_HOME"] = join(scratch, "moved");
    expect(host.sharedDocsRigsRoot()).toBe(join(scratch, "moved", "shared-docs", "rigs"));
  });

  it("a changed override is followed at the next call, not read once", () => {
    const host = createNodeHostEnvironment(() => "tmux");
    vi.stubEnv("OPENRIG_SHARED_DOCS_ROOT", join(scratch, "first"));
    expect(host.sharedDocsRigsRoot()).toBe(join(scratch, "first", "rigs"));
    vi.stubEnv("OPENRIG_SHARED_DOCS_ROOT", join(scratch, "second"));
    expect(host.sharedDocsRigsRoot()).toBe(join(scratch, "second", "rigs"));
  });

  it("the fake reads no environment: an override in the process does not move it", () => {
    vi.stubEnv("OPENRIG_SHARED_DOCS_ROOT", join(scratch, "named-docs"));
    const host = fixedHostEnvironment({ openrigHome: join(scratch, "instance") });
    expect(host.sharedDocsRigsRoot()).toBe(join(scratch, "instance", "shared-docs", "rigs"));
  });
});
