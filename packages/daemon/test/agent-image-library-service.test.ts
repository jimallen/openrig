// PL-016 — library service tests.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  AgentImageLibraryService,
  agentImageId,
  parseAgentImageId,
  estimateTokensFromBytes,
} from "../src/domain/agent-images/agent-image-library-service.js";
import type { AgentImageManifest } from "../src/domain/agent-images/agent-image-types.js";
import { nodeImageShelf, nodeSpecLibrary } from "./helpers/agent-image-shelves.js";
import { parseInstant } from "../src/domain/time-values.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { must } from "./helpers/must.js";

function writeImage(root: string, name: string, manifest: string, files: Record<string, string>) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.yaml"), manifest);
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(dir, path), content);
  }
}

describe("AgentImageLibraryService", () => {
  let tmp: string;
  let userRoot: string;
  let workspaceRoot: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "agent-image-lib-"));
    userRoot = join(tmp, "user");
    workspaceRoot = join(tmp, "workspace");
    mkdirSync(userRoot, { recursive: true });
    mkdirSync(workspaceRoot, { recursive: true });
  });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

  it("refuses a direct non-force discard of a pinned image before touching its directory", () => {
    writeImage(userRoot, "pinned", `
name: pinned
version: 1
runtime: claude-code
source_seat: x@y
source_session_id: sid
source_resume_token: tok
files: []
`, {});
    const lib = new AgentImageLibraryService({ shelf: nodeImageShelf, roots: [{ path: userRoot, sourceType: "user_file" }], clock: systemClock });
    lib.scan();
    const id = agentImageId("pinned", "1");
    lib.pin(id);

    let refusal: unknown;
    try {
      lib.discard(id, {}, { force: false, specRoots: [], specLibrary: nodeSpecLibrary });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({ code: "image_referenced", details: { reasons: ["pinned"] } });
    expect(existsSync(join(userRoot, "pinned", "manifest.yaml"))).toBe(true);
  });

  it("refuses failed-fork cleanup aimed at an existing protected image", () => {
    writeImage(userRoot, "pinned", `
name: pinned
version: 1
runtime: claude-code
source_seat: x@y
source_session_id: sid
source_resume_token: tok
files: []
`, {});
    const lib = new AgentImageLibraryService({ shelf: nodeImageShelf, roots: [{ path: userRoot, sourceType: "user_file" }], clock: systemClock });
    lib.scan();
    lib.pin(agentImageId("pinned", "1"));

    expect(() => { lib.discardPending({ imagePath: join(userRoot, "pinned") }); }).toThrow();
    expect(existsSync(join(userRoot, "pinned", "manifest.yaml"))).toBe(true);
    expect(existsSync(join(userRoot, "pinned", ".pinned"))).toBe(true);
  });

  it("allows an explicitly forced discard of a pinned image", () => {
    writeImage(userRoot, "pinned", `
name: pinned
version: 1
runtime: claude-code
source_seat: x@y
source_session_id: sid
source_resume_token: tok
files: []
`, {});
    const lib = new AgentImageLibraryService({ shelf: nodeImageShelf, roots: [{ path: userRoot, sourceType: "user_file" }], clock: systemClock });
    lib.scan();
    const id = agentImageId("pinned", "1");
    lib.pin(id);

    lib.discard(id, {}, { force: true, specRoots: [], specLibrary: nodeSpecLibrary });
    expect(existsSync(join(userRoot, "pinned", "manifest.yaml"))).toBe(false);
  });

  it("prune({ dryRun: false, force: true }) removes a single-root protected image while force: false leaves it intact (workspaces-39r49 L110)", () => {
    writeImage(userRoot, "pinned-prune", `
name: pinned-prune
version: 1
runtime: claude-code
source_seat: x@y
source_session_id: sid
source_resume_token: tok
files: []
`, {});
    const lib = new AgentImageLibraryService({ shelf: nodeImageShelf, roots: [{ path: userRoot, sourceType: "user_file" }], clock: systemClock });
    lib.scan();
    const id = agentImageId("pinned-prune", "1");
    lib.pin(id);

    const nonForced = lib.prune({ dryRun: false, force: false, specRoots: [], specLibrary: nodeSpecLibrary });
    expect(nonForced).toMatchObject({ dryRun: false, forced: false, deleted: [], errors: [] });
    expect(existsSync(join(userRoot, "pinned-prune", "manifest.yaml"))).toBe(true);

    const forced = lib.prune({ dryRun: false, force: true, specRoots: [], specLibrary: nodeSpecLibrary });
    expect(forced).toMatchObject({ dryRun: false, forced: true, deleted: [id], errors: [] });
    expect(existsSync(join(userRoot, "pinned-prune", "manifest.yaml"))).toBe(false);
    expect(lib.list()).toEqual([]);
  });

  it("scans an image and emits a normalized entry", () => {
    writeImage(userRoot, "smoke", `
name: smoke
version: 1
runtime: claude-code
source_seat: x@y
source_session_id: sid
source_resume_token: tok
files: []
`, {});
    const lib = new AgentImageLibraryService({ shelf: nodeImageShelf,
      roots: [{ path: userRoot, sourceType: "user_file" }],
      clock: systemClock,
    });
    const result = lib.scan();
    expect(result.count).toBe(1);
    expect(result.errors).toEqual([]);
    const entries = lib.list();
    expect(must(entries[0]).id).toBe(agentImageId("smoke", "1"));
    expect(must(entries[0]).runtime).toBe("claude-code");
    expect(must(entries[0]).sourceResumeToken).toBe("tok");
    expect(must(entries[0]).stats.forkCount).toBe(0);
    expect(must(entries[0]).pinned).toBe(false);
  });

  it("captures parse errors instead of throwing them out of scan", () => {
    writeImage(userRoot, "broken", "{not valid yaml", {});
    const lib = new AgentImageLibraryService({ shelf: nodeImageShelf,
      roots: [{ path: userRoot, sourceType: "user_file" }],
      clock: systemClock,
    });
    const result = lib.scan();
    expect(result.count).toBe(0);
    expect(result.errors).toHaveLength(1);
    expect(must(result.errors[0]).error).toContain("manifest_parse_error");
  });

  it("recordConsumption increments fork count + bumps lastUsedAt", () => {
    writeImage(userRoot, "p", `
name: p
version: 1
runtime: claude-code
source_seat: x
source_session_id: s
source_resume_token: t
files: []
`, {});
    const lib = new AgentImageLibraryService({ shelf: nodeImageShelf,
      roots: [{ path: userRoot, sourceType: "user_file" }],
      clock: systemClock,
    });
    lib.scan();
    const before = must(lib.list()[0]);
    expect(before.stats.forkCount).toBe(0);

    lib.recordConsumption(before.id, { clock: { now: () => parseInstant("2026-05-04T20:00:00.000Z") } });
    const after = must(lib.list()[0]);
    expect(after.stats.forkCount).toBe(1);
    expect(after.stats.lastUsedAt).toBe("2026-05-04T20:00:00.000Z");

    // stats.json is rewritten with the new values
    const statsPath = join(after.sourcePath, "stats.json");
    expect(existsSync(statsPath)).toBe(true);
    const stats = JSON.parse(readFileSync(statsPath, "utf-8")) as { forkCount: number };
    expect(stats.forkCount).toBe(1);
  });

  it("recordConsumption with incrementForkCount: false bumps lastUsedAt only", () => {
    writeImage(userRoot, "p", `
name: p
version: 1
runtime: claude-code
source_seat: x
source_session_id: s
source_resume_token: t
files: []
`, {});
    const lib = new AgentImageLibraryService({ shelf: nodeImageShelf,
      roots: [{ path: userRoot, sourceType: "user_file" }],
      clock: systemClock,
    });
    lib.scan();
    const before = must(lib.list()[0]);
    expect(before.stats.forkCount).toBe(0);

    // Pre-launch optimistic call — bumps lastUsedAt without inflating
    // fork_count (lastUsedAt records intent regardless of outcome).
    lib.recordConsumption(before.id, {
      incrementForkCount: false,
      clock: { now: () => parseInstant("2026-05-04T20:00:00.000Z") },
    });
    const afterIntent = must(lib.list()[0]);
    expect(afterIntent.stats.forkCount).toBe(0);
    expect(afterIntent.stats.lastUsedAt).toBe("2026-05-04T20:00:00.000Z");

    // Post-launch success call — bumps fork_count.
    lib.recordConsumption(before.id, {
      incrementForkCount: true,
      clock: { now: () => parseInstant("2026-05-04T20:00:05.000Z") },
    });
    const afterSuccess = must(lib.list()[0]);
    expect(afterSuccess.stats.forkCount).toBe(1);
    expect(afterSuccess.stats.lastUsedAt).toBe("2026-05-04T20:00:05.000Z");
  });

  it("recordConsumption uses the service Clock when no per-call clock override is passed", () => {
    writeImage(userRoot, "p", `
name: p
version: 1
runtime: claude-code
source_seat: x
source_session_id: s
source_resume_token: t
files: []
`, {});
    const lib = new AgentImageLibraryService({ shelf: nodeImageShelf,
      roots: [{ path: userRoot, sourceType: "user_file" }],
      clock: { now: () => parseInstant("2026-05-04T20:00:00.000Z") },
    });
    lib.scan();
    const before = must(lib.list()[0]);
    lib.recordConsumption(before.id);
    const after = must(lib.list()[0]);
    expect(after.stats.forkCount).toBe(1);
    expect(after.stats.lastUsedAt).toBe("2026-05-04T20:00:00.000Z");
  });

  it("pin / unpin write and remove the .pinned sentinel", () => {
    writeImage(userRoot, "p", `
name: p
version: 1
runtime: claude-code
source_seat: x
source_session_id: s
source_resume_token: t
files: []
`, {});
    const lib = new AgentImageLibraryService({ shelf: nodeImageShelf,
      roots: [{ path: userRoot, sourceType: "user_file" }],
      clock: systemClock,
    });
    lib.scan();
    const id = must(lib.list()[0]).id;
    lib.pin(id);
    expect(existsSync(join(userRoot, "p", ".pinned"))).toBe(true);
    expect(must(lib.list()[0]).pinned).toBe(true);
    lib.unpin(id);
    expect(existsSync(join(userRoot, "p", ".pinned"))).toBe(false);
    expect(must(lib.list()[0]).pinned).toBe(false);
  });

  it("install writes manifest + stats + supplementary files", () => {
    const lib = new AgentImageLibraryService({ shelf: nodeImageShelf,
      roots: [{ path: userRoot, sourceType: "user_file" }],
      clock: systemClock,
    });
    const manifest: AgentImageManifest = {
      name: "installed",
      version: "1",
      runtime: "claude-code",
      sourceSeat: "x@y",
      sourceSessionId: "sid",
      sourceResumeToken: "tok",
      createdAt: "2026-05-04T19:00:00Z",
      notes: "Installed via install()",
      files: [{ path: "supplement.md", role: "notes" }],
    };
    const fileContents: Map<string, string> = new Map([["supplement.md", "supplementary content"]]);
    const targetDir = lib.install(userRoot, manifest, fileContents);
    expect(existsSync(join(targetDir, "manifest.yaml"))).toBe(true);
    expect(existsSync(join(targetDir, "stats.json"))).toBe(true);
    expect(readFileSync(join(targetDir, "supplement.md"), "utf-8")).toBe("supplementary content");
    // Re-scan picks up the new entry
    lib.scan();
    expect(lib.list()).toHaveLength(1);
    expect(must(lib.list()[0]).name).toBe("installed");
  });

  it("install rejects duplicate name", () => {
    const lib = new AgentImageLibraryService({ shelf: nodeImageShelf,
      roots: [{ path: userRoot, sourceType: "user_file" }],
      clock: systemClock,
    });
    const manifest: AgentImageManifest = {
      name: "dup", version: "1", runtime: "claude-code",
      sourceSeat: "x", sourceSessionId: "s", sourceResumeToken: "t",
      createdAt: "2026-01-01T00:00:00Z", files: [],
    };
    lib.install(userRoot, manifest, new Map());
    expect(() => lib.install(userRoot, manifest, new Map())).toThrow(/already exists/);
  });

  // workspaces-p646 (CoS ruling 2026-12-01): no root wins a collision any more. The library lists both copies and an id lookup refuses.
  it("a collision keeps both copies, and a lookup by the shared id refuses rather than picks a root", () => {
    const sameManifest = `
name: collision
version: 1
runtime: claude-code
source_seat: x
source_session_id: s
source_resume_token: t
files: []
`;
    writeImage(userRoot, "collision", sameManifest, {});
    writeImage(workspaceRoot, "collision", sameManifest, {});
    const lib = new AgentImageLibraryService({ shelf: nodeImageShelf,
      roots: [
        { path: userRoot, sourceType: "user_file" },
        { path: workspaceRoot, sourceType: "workspace" },
      ],
      clock: systemClock,
    });
    lib.scan();
    expect(lib.list().map((e) => e.sourceType).sort()).toEqual(["user_file", "workspace"]);
    expect(() => lib.get("agent-image:collision:1")).toThrow(/held by 2 library roots/);
  });
});

describe("agentImageId / parseAgentImageId", () => {
  it("encodes and decodes name:version", () => {
    expect(agentImageId("foo", "1")).toBe("agent-image:foo:1");
    expect(parseAgentImageId("agent-image:foo:1")).toEqual({ name: "foo", version: "1" });
  });

  it("splits on the LAST colon so names with colons round-trip", () => {
    const id = agentImageId("project:alpha", "3");
    expect(parseAgentImageId(id)).toEqual({ name: "project:alpha", version: "3" });
  });

  it("returns null for non-agent-image ids", () => {
    expect(parseAgentImageId("context-pack:foo:1")).toBeNull();
    expect(parseAgentImageId("workflow:foo:1")).toBeNull();
  });
});

describe("estimateTokensFromBytes", () => {
  it("uses chars/4 heuristic", () => {
    expect(estimateTokensFromBytes(0)).toBe(0);
    expect(estimateTokensFromBytes(7)).toBe(2);
    expect(estimateTokensFromBytes(100)).toBe(25);
  });
});
