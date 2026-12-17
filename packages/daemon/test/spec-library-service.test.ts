import { nodeSpecLibraryFiles } from "../src/adapters/node-spec-library-files.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync, linkSync, readFileSync, existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SpecLibraryService } from "../src/domain/spec-library-service.js";
import { SpecReviewService } from "../src/domain/spec-review-service.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

const VALID_RIG_YAML = `
version: "0.2"
name: test-rig
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: "local:agents/impl"
        runtime: claude-code
        profile: default
        cwd: /tmp
    edges: []
edges: []
`;

const VALID_AGENT_YAML = `
name: test-agent
version: "1.0"
defaults:
  runtime: claude-code
profiles:
  default:
    uses: []
resources:
  skills: []
startup:
  files: []
  actions: []
`;

const INVALID_YAML = `
this is not: a valid spec
at all:
  - just random keys
`;

describe("SpecLibraryService", () => {
  let tmpDir: string;
  let specReviewService: SpecReviewService;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "spec-lib-"));
    specReviewService = new SpecReviewService();
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function createLibrary(roots?: { path: string; sourceType: "builtin" | "user_file" }[]) {
    return new SpecLibraryService({ files: nodeSpecLibraryFiles, guardedRead: nodeGuardedReadOps,
      roots: roots ?? [{ path: tmpDir, sourceType: "user_file" }],
      specReviewService,
    });
  }

  it("scan discovers rig specs validated by SpecReviewService", () => {
    writeFileSync(join(tmpDir, "my-rig.yaml"), VALID_RIG_YAML);

    const lib = createLibrary();
    lib.scan();

    const entries = lib.list();
    expect(entries).toHaveLength(1);
    expect(must(entries[0]).kind).toBe("rig");
    expect(must(entries[0]).name).toBe("test-rig");
    expect(must(entries[0]).sourceType).toBe("user_file");
    expect(must(entries[0]).sourcePath).toContain("my-rig.yaml");
  });

  describe("linked specs", () => {
    let outside: string;
    beforeEach(() => { outside = mkdtempSync(join(tmpdir(), "spec-lib-outside-")); });
    afterEach(() => { rmSync(outside, { recursive: true, force: true }); });

    it("lists a spec reached through a symlinked folder or file", () => {
      mkdirSync(join(outside, "team"));
      writeFileSync(join(outside, "team", "rig.yaml"), VALID_RIG_YAML);
      writeFileSync(join(outside, "agent.yaml"), VALID_AGENT_YAML);
      symlinkSync(join(outside, "team"), join(tmpDir, "team"));
      symlinkSync(join(outside, "agent.yaml"), join(tmpDir, "linked-agent.yaml"));
      const lib = createLibrary();
      lib.scan();
      const entries = lib.list().map((e) => [e.kind, e.name, e.sourcePath]).sort();
      // A linked spec launches from where its file really lives, so relative refs resolve there.
      expect(entries).toEqual([
        ["agent", "test-agent", realpathSync(join(outside, "agent.yaml"))],
        ["rig", "test-rig", realpathSync(join(outside, "team", "rig.yaml"))],
      ]);
    });

    it("keeps the walked path for a spec that is not linked, even under a linked root", () => {
      writeFileSync(join(outside, "rig.yaml"), VALID_RIG_YAML);
      const linkedRoot = join(tmpDir, "root-link");
      symlinkSync(outside, linkedRoot);
      const lib = createLibrary([{ path: linkedRoot, sourceType: "user_file" }]);
      lib.scan();
      expect(lib.list().map((e) => e.sourcePath)).toEqual([join(linkedRoot, "rig.yaml")]);
    });

    it("survives a link cycle and a broken link", () => {
      writeFileSync(join(tmpDir, "rig.yaml"), VALID_RIG_YAML);
      symlinkSync(tmpDir, join(tmpDir, "loop"));
      symlinkSync(join(outside, "missing"), join(tmpDir, "broken"));
      const lib = createLibrary();
      lib.scan();
      expect(lib.list().map((e) => e.sourcePath)).toEqual([join(tmpDir, "rig.yaml")]);
    });

    it("refuses to remove or rename a linked spec, leaving its real file untouched", () => {
      mkdirSync(join(outside, "team"));
      writeFileSync(join(outside, "team", "rig.yaml"), VALID_RIG_YAML);
      symlinkSync(join(outside, "team"), join(tmpDir, "team"));
      const lib = createLibrary();
      lib.scan();
      const id = must(lib.list()[0]).id;
      const removed = lib.remove(id);
      expect(removed.ok).toBe(false);
      expect(removed.ok === false && removed.code).toBe("read_only");
      const renamed = lib.rename(id, "other");
      expect(renamed.ok === false && renamed.code).toBe("read_only");
      expect(readFileSync(join(outside, "team", "rig.yaml"), "utf-8")).toBe(VALID_RIG_YAML);
      expect(existsSync(join(tmpDir, "team", "other.yaml"))).toBe(false);
    });

    it("still removes a spec the library owns", () => {
      writeFileSync(join(tmpDir, "rig.yaml"), VALID_RIG_YAML);
      const lib = createLibrary();
      lib.scan();
      expect(lib.remove(must(lib.list()[0]).id).ok).toBe(true);
      expect(existsSync(join(tmpDir, "rig.yaml"))).toBe(false);
    });
  });

  it("scan discovers agent specs validated by SpecReviewService", () => {
    writeFileSync(join(tmpDir, "my-agent.yaml"), VALID_AGENT_YAML);

    const lib = createLibrary();
    lib.scan();

    const entries = lib.list();
    expect(entries).toHaveLength(1);
    expect(must(entries[0]).kind).toBe("agent");
    expect(must(entries[0]).name).toBe("test-agent");
  });

  it("scan skips files that fail both rig and agent validation", () => {
    writeFileSync(join(tmpDir, "valid.yaml"), VALID_RIG_YAML);
    writeFileSync(join(tmpDir, "invalid.yaml"), INVALID_YAML);
    writeFileSync(join(tmpDir, "not-yaml.txt"), "just text");

    const lib = createLibrary();
    lib.scan();

    const entries = lib.list();
    expect(entries).toHaveLength(1);
    expect(must(entries[0]).name).toBe("test-rig");
  });

  it("list with kind filter returns only matching entries", () => {
    writeFileSync(join(tmpDir, "rig.yaml"), VALID_RIG_YAML);
    writeFileSync(join(tmpDir, "agent.yaml"), VALID_AGENT_YAML);

    const lib = createLibrary();
    lib.scan();

    expect(lib.list({ kind: "rig" })).toHaveLength(1);
    expect(lib.list({ kind: "agent" })).toHaveLength(1);
    expect(lib.list()).toHaveLength(2);
  });

  it("get returns entry with YAML content from disk", () => {
    writeFileSync(join(tmpDir, "rig.yaml"), VALID_RIG_YAML);

    const lib = createLibrary();
    lib.scan();

    const entries = lib.list();
    const result = lib.get(must(entries[0]).id);
    expect(result).not.toBeNull();
    expect(must(result).entry.name).toBe("test-rig");
    expect(must(result).yaml).toContain("test-rig");
  });

  it("IDs are deterministic across rescans", () => {
    writeFileSync(join(tmpDir, "rig.yaml"), VALID_RIG_YAML);

    const lib = createLibrary();
    lib.scan();
    const id1 = must(lib.list()[0]).id;
    lib.scan();
    const id2 = must(lib.list()[0]).id;
    expect(id1).toBe(id2);
  });

  it("scan discovers nested specs and preserves relative paths in IDs", () => {
    mkdirSync(join(tmpDir, "agents", "development", "implementer"), { recursive: true });
    writeFileSync(join(tmpDir, "agents", "development", "implementer", "agent.yaml"), VALID_AGENT_YAML);

    const lib = createLibrary([{ path: tmpDir, sourceType: "builtin" }]);
    lib.scan();

    const entries = lib.list({ kind: "agent" });
    expect(entries).toHaveLength(1);
    expect(must(entries[0]).name).toBe("test-agent");
    expect(must(entries[0]).relativePath).toBe("agents/development/implementer/agent.yaml");

    lib.scan();
    expect(must(lib.list({ kind: "agent" })[0]).id).toBe(must(entries[0]).id);
  });

  it("builtin scan ignores nested template yaml that is not a rig or agent entrypoint", () => {
    mkdirSync(join(tmpDir, "rigs", "launch", "demo"), { recursive: true });
    mkdirSync(join(tmpDir, "agents", "shared", "skills", "process", "containerized-e2e", "templates"), { recursive: true });
    writeFileSync(join(tmpDir, "rigs", "launch", "demo", "rig.yaml"), VALID_RIG_YAML);
    writeFileSync(
      join(tmpDir, "agents", "shared", "skills", "process", "containerized-e2e", "templates", "control-plane-test.yaml"),
      VALID_RIG_YAML,
    );

    const lib = createLibrary([{ path: tmpDir, sourceType: "builtin" }]);
    lib.scan();

    const rigs = lib.list({ kind: "rig" });
    expect(rigs).toHaveLength(1);
    expect(must(rigs[0]).relativePath).toBe("rigs/launch/demo/rig.yaml");
  });

  // OPR.0.3.2.22 Bug 4 — walkYamlFiles now skips noise directories
  // (.worktrees, node_modules, .git, dist, build, .turbo, .next). The
  // conveyor.yaml under .worktrees/release-0.3.0-... is the load-bearing
  // case from the openrig-comms paper-cut report; this pins the
  // SKIP_DIRS guard at the SpecLibraryService.scan() seam.
  it("scan skips yaml files inside noise directories (SKIP_DIRS)", () => {
    writeFileSync(join(tmpDir, "canonical.yaml"), VALID_RIG_YAML);

    const NOISE_DIRS = [".worktrees", "node_modules", ".git", "dist", "build", ".turbo", ".next"];
    for (const dir of NOISE_DIRS) {
      mkdirSync(join(tmpDir, dir, "deeper"), { recursive: true });
      writeFileSync(join(tmpDir, dir, "deeper", "noise.yaml"), VALID_RIG_YAML.replace("test-rig", `noise-${dir}`));
    }

    const lib = createLibrary();
    lib.scan();

    const entries = lib.list();
    expect(entries, `expected only canonical rig (got ${JSON.stringify(entries.map((e) => e.relativePath))})`).toHaveLength(1);
    expect(must(entries[0]).sourcePath).toContain("canonical.yaml");
    for (const dir of NOISE_DIRS) {
      expect(entries.every((e) => !e.sourcePath.includes(`/${dir}/`)), `entry from ${dir} leaked through SKIP_DIRS`).toBe(true);
    }
  });
  describe("guarded scan (OF-16)", () => {
    function warnings(fn: () => void): string[] {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => { return; });
      try { fn(); return warn.mock.calls.map((c) => String(c[0])); } finally { warn.mockRestore(); }
    }

    it("a spec over the spec-sized cap is skipped and logged; a normal sibling is still indexed", () => {
      writeFileSync(join(tmpDir, "big.yaml"), VALID_RIG_YAML + "# " + "x".repeat(300 * 1024) + "\n");
      writeFileSync(join(tmpDir, "ok.yaml"), VALID_RIG_YAML);
      const lib = createLibrary();
      const msgs = warnings(() => { lib.scan(); });
      expect(lib.list().map((e) => e.sourcePath)).toEqual([join(tmpDir, "ok.yaml")]);
      expect(msgs.filter((m) => m.includes("big.yaml") && m.includes("limit"))).toHaveLength(1);
    });

    it("a hard-linked spec is skipped and logged", () => {
      writeFileSync(join(tmpDir, "orig.yaml"), VALID_RIG_YAML);
      linkSync(join(tmpDir, "orig.yaml"), join(tmpDir, "alias.yaml"));
      const lib = createLibrary();
      const msgs = warnings(() => { lib.scan(); });
      expect(lib.list()).toEqual([]);
      expect(msgs.filter((m) => m.includes("hard links"))).toHaveLength(2);
    });

    it("a FIFO named *.yaml does not stall the scan (the walk already skips non-files; green at base)", () => {
      execFileSync("mkfifo", [join(tmpDir, "pipe.yaml")]);
      writeFileSync(join(tmpDir, "ok.yaml"), VALID_RIG_YAML);
      const lib = createLibrary();
      lib.scan();
      expect(lib.list()).toHaveLength(1);
    });
  });

  // OF-111: get and rename read an entry's file AFTER the scan indexed it, so the file can have changed since. They use
  // the scan's guarded reader. (No FIFO row: at base a plain read of a FIFO blocks forever, which would hang the suite.)
  describe("guarded get and rename (OF-111)", () => {
    const OVER_CAP = "# " + "x".repeat(300 * 1024) + "\n";

    it("get returns the yaml of an unchanged entry (control)", () => {
      writeFileSync(join(tmpDir, "ok.yaml"), VALID_RIG_YAML);
      const lib = createLibrary();
      lib.scan();
      const got = lib.get(must(lib.list()[0]).id);
      expect(got?.yaml).toBe(VALID_RIG_YAML);
    });

    it("get refuses an entry whose file grew past the spec-sized cap after the scan", () => {
      writeFileSync(join(tmpDir, "ok.yaml"), VALID_RIG_YAML);
      const lib = createLibrary();
      lib.scan();
      const id = must(lib.list()[0]).id;
      writeFileSync(join(tmpDir, "ok.yaml"), VALID_RIG_YAML + OVER_CAP);
      expect(lib.get(id)).toBeNull();
    });

    it("get refuses an entry whose file gained a second hard link after the scan", () => {
      writeFileSync(join(tmpDir, "ok.yaml"), VALID_RIG_YAML);
      const lib = createLibrary();
      lib.scan();
      const id = must(lib.list()[0]).id;
      const outside = mkdtempSync(join(tmpdir(), "spec-lib-outside-"));
      try {
        linkSync(join(tmpDir, "ok.yaml"), join(outside, "alias.yaml"));
        expect(lib.get(id)).toBeNull();
      } finally { rmSync(outside, { recursive: true, force: true }); }
    });

    it("get of a workflow entry gives no yaml for a file past the cap, and the yaml for a normal one", () => {
      const lib = createLibrary();
      writeFileSync(join(tmpDir, "wf-ok.yaml"), "name: wf\n");
      writeFileSync(join(tmpDir, "wf-big.yaml"), "name: wf\n" + OVER_CAP);
      const wf = (id: string, file: string) => ({
        id, kind: "workflow" as const, name: id, version: "1", sourceType: "user_file" as const,
        sourcePath: join(tmpDir, file), relativePath: file, updatedAt: "2026-01-01T00:00:00.000Z", isBuiltIn: false,
      });
      lib.setWorkflowEntries([wf("wf-ok", "wf-ok.yaml"), wf("wf-big", "wf-big.yaml")].map((e) => stubOf<Parameters<typeof lib.setWorkflowEntries>[0][number]>(e)));
      expect(lib.get("wf-ok")?.yaml).toBe("name: wf\n");
      expect(lib.get("wf-big")?.yaml).toBe("");
    });

    it("rename writes nothing through a file that gained a second hard link after the scan", () => {
      writeFileSync(join(tmpDir, "ok.yaml"), VALID_RIG_YAML);
      const lib = createLibrary();
      lib.scan();
      const id = must(lib.list()[0]).id;
      const outside = mkdtempSync(join(tmpdir(), "spec-lib-outside-"));
      try {
        const alias = join(outside, "alias.yaml");
        linkSync(join(tmpDir, "ok.yaml"), alias);

        const result = lib.rename(id, "renamed-rig");

        expect(result.ok).toBe(false);
        // The alias is some other file; rewriting through the link would have changed it.
        expect(readFileSync(alias, "utf-8")).toBe(VALID_RIG_YAML);
        expect(readFileSync(join(tmpDir, "ok.yaml"), "utf-8")).toBe(VALID_RIG_YAML);
      } finally { rmSync(outside, { recursive: true, force: true }); }
    });

    it("rename still renames an unchanged entry (control)", () => {
      writeFileSync(join(tmpDir, "ok.yaml"), VALID_RIG_YAML);
      const lib = createLibrary();
      lib.scan();
      const result = lib.rename(must(lib.list()[0]).id, "renamed-rig");
      expect(result.ok).toBe(true);
      expect(existsSync(join(tmpDir, "renamed-rig.yaml"))).toBe(true);
    });
  });
});
