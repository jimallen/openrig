// workspaces-pocg.32.1 (U1): a mission's status has one authoritative owner, and the slices context owns the rule.
//   1. mission.yaml metadata.status; else 2. the resolved node document's front matter (SPEC.md, then README.md); else
//   3. a new SPEC.md. Completing a mission writes `complete` to that owner and to no other file.
// The route reads and writes through the MissionStatusStore port; the slice indexer's status read calls the same rule.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { MissionStatusStore } from "../src/domain/slices/mission-status.js";
import { normaliseBareSpecifier, scanImports } from "./helpers/fork-hexagonal-boundary.js";

const DAEMON = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROUTE = "src/routes/missions.ts";

// Loaded per test, so a base without the module fails each behaviour row on its own, never the file's collection.
const domain = () => import("../src/domain/slices/mission-status.js");

/** An in-memory store over a map of document path -> text, recording every write. */
function memoryStore(files: Record<string, string>): MissionStatusStore & { files: Map<string, string>; writes: string[] } {
  const map = new Map(Object.entries(files));
  const writes: string[] = [];
  return {
    files: map,
    writes,
    documentExists: (p) => map.has(p),
    readDocument: (p) => {
      const text = map.get(p);
      if (text === undefined) throw new Error(`ENOENT: ${p}`);
      return text;
    },
    writeDocument: (p, text) => { writes.push(p); map.set(p, text); },
  };
}

const M = "/w/missions/m1";

describe("workspaces-pocg.32.1: the missions route does no file I/O", () => {
  it("routes/missions.ts performs no file I/O", () => {
    const { edges } = scanImports(ROUTE, readFileSync(path.join(DAEMON, ROUTE), "utf8"));
    const io = edges.filter((e) => !e.specifier.startsWith(".") && ["node:fs", "node:fs/promises"].includes(normaliseBareSpecifier(e.specifier)));
    expect(io.map((e) => `${e.specifier}:${String(e.line)}`)).toEqual([]);
  });
});

describe("workspaces-pocg.32.1: completeMission writes complete to the one owner", () => {
  it("owner 1, the counterexample: a mission with mission.yaml and a README changes only mission.yaml; comments and other fields survive", async () => {
    const { completeMission } = await domain();
    const readme = "---\nstatus: active\n---\n# M1\n";
    const store = memoryStore({
      [`${M}/mission.yaml`]: "# authored by hand\nmetadata:\n  id: m1\n  status: active # keep me\nspec:\n  slices: []\n",
      [`${M}/README.md`]: readme,
    });
    completeMission(store, M);
    expect(store.writes).toEqual([`${M}/mission.yaml`]);
    expect(store.files.get(`${M}/mission.yaml`)).toBe("# authored by hand\nmetadata:\n  id: m1\n  status: complete # keep me\nspec:\n  slices: []\n");
    expect(store.files.get(`${M}/README.md`)).toBe(readme);
  });

  it("owner 1 without a status field gains metadata.status", async () => {
    const { completeMission } = await domain();
    const store = memoryStore({ [`${M}/mission.yaml`]: "metadata:\n  id: m1\n" });
    completeMission(store, M);
    expect(store.files.get(`${M}/mission.yaml`)).toBe("metadata:\n  id: m1\n  status: complete\n");
  });

  it("owner 1 that does not parse is refused and nothing is written", async () => {
    const { completeMission } = await domain();
    const store = memoryStore({ [`${M}/mission.yaml`]: "metadata: [unclosed\n", [`${M}/SPEC.md`]: "---\nstatus: active\n---\n" });
    // The caller (POST .../complete answers 500 with the message) is told it is the manifest's YAML, not an internal symptom.
    expect(() => { completeMission(store, M); }).toThrow(expect.objectContaining({ name: "YAMLParseError" }));
    expect(store.writes).toEqual([]);
  });

  it("owner 2: no manifest, the resolved node document (SPEC.md before README.md) gets the status; the other file is untouched", async () => {
    const { completeMission } = await domain();
    const readme = "---\nstatus: active\n---\nlegacy\n";
    const store = memoryStore({ [`${M}/SPEC.md`]: "---\ntitle: M1\nstatus: active\n---\nbody\n", [`${M}/README.md`]: readme });
    completeMission(store, M);
    expect(store.writes).toEqual([`${M}/SPEC.md`]);
    expect(store.files.get(`${M}/SPEC.md`)).toBe("---\ntitle: M1\nstatus: complete\n---\nbody\n");
    expect(store.files.get(`${M}/README.md`)).toBe(readme);
  });

  it("owner 2, a legacy README-only mission: a front matter without status gains one; a document without front matter gets one", async () => {
    const { completeMission } = await domain();
    const a = memoryStore({ [`${M}/README.md`]: "---\ntitle: M1\n---\nbody\n" });
    completeMission(a, M);
    expect(a.writes).toEqual([`${M}/README.md`]);
    expect(a.files.get(`${M}/README.md`)).toBe("---\ntitle: M1\nstatus: complete\n---\nbody\n");
    const b = memoryStore({ [`${M}/README.md`]: "# M1\n" });
    completeMission(b, M);
    expect(b.files.get(`${M}/README.md`)).toBe("---\nstatus: complete\n---\n# M1\n");
  });

  it("owner 3: a mission with neither gets a new SPEC.md", async () => {
    const { completeMission } = await domain();
    const store = memoryStore({});
    completeMission(store, M);
    expect(store.writes).toEqual([`${M}/SPEC.md`]);
    expect(store.files.get(`${M}/SPEC.md`)).toBe("---\nstatus: complete\n---\n");
  });

  it("workspaces-sutf: completing a CRLF node document keeps the newline before status: so status reads back as complete", async () => {
    const { completeMission, readMissionNodeDocumentStatus } = await domain();
    const lastLine = memoryStore({ [`${M}/SPEC.md`]: "---\r\ntitle: M1\r\nstatus: active\r\n---\r\nbody\r\n" });
    completeMission(lastLine, M);
    expect(lastLine.files.get(`${M}/SPEC.md`)).toBe("---\ntitle: M1\r\nstatus: complete\n---\r\nbody\r\n");
    expect(readMissionNodeDocumentStatus(lastLine, M)).toBe("complete");

    const midLine = memoryStore({ [`${M}/SPEC.md`]: "---\r\ntitle: M1\r\nstatus: active\r\nowner: jim\r\n---\r\nbody\r\n" });
    completeMission(midLine, M);
    expect(midLine.files.get(`${M}/SPEC.md`)).toBe("---\ntitle: M1\r\nstatus: complete\r\nowner: jim\n---\r\nbody\r\n");
    expect(readMissionNodeDocumentStatus(midLine, M)).toBe("complete");
  });
});

describe("workspaces-pocg.32.1: readMissionNodeDocumentStatus reads the node document's front matter", () => {
  it("returns the status string, unquoted; null when there is no node document, no front matter or an empty value", async () => {
    const { readMissionNodeDocumentStatus } = await domain();
    expect(readMissionNodeDocumentStatus(memoryStore({ [`${M}/SPEC.md`]: "---\nstatus: \"complete\"\n---\n" }), M)).toBe("complete");
    expect(readMissionNodeDocumentStatus(memoryStore({ [`${M}/README.md`]: "---\r\nstatus: active\r\n---\r\n" }), M)).toBe("active");
    expect(readMissionNodeDocumentStatus(memoryStore({}), M)).toBeNull();
    expect(readMissionNodeDocumentStatus(memoryStore({ [`${M}/README.md`]: "# no front matter\n" }), M)).toBeNull();
    expect(readMissionNodeDocumentStatus(memoryStore({ [`${M}/README.md`]: "---\nstatus:\n---\n" }), M)).toBeNull();
    // the node document half only, as its name says: a manifest that says complete is not read here
    expect(readMissionNodeDocumentStatus(memoryStore({ [`${M}/mission.yaml`]: "metadata:\n  status: complete\n", [`${M}/README.md`]: "---\nstatus: active\n---\n" }), M)).toBe("active");
  });

  it("one parser: the slices context's parseFrontmatter (the route's private regex copy is gone), so a `---` opening with trailing spaces still reads", async () => {
    const { readMissionNodeDocumentStatus } = await domain();
    expect(readMissionNodeDocumentStatus(memoryStore({ [`${M}/SPEC.md`]: "---  \nstatus: active\n---\n" }), M)).toBe("active");
  });

  it("SPEC.md wins over README.md", async () => {
    const { readMissionNodeDocumentStatus } = await domain();
    expect(readMissionNodeDocumentStatus(memoryStore({ [`${M}/SPEC.md`]: "---\nstatus: draft\n---\n", [`${M}/README.md`]: "---\nstatus: complete\n---\n" }), M)).toBe("draft");
  });
});

// server.ts is the composition point for route context; no unit test runs createApp against /api/missions, so the wiring is
// pinned by its text (the house form of the *-wiring tests), with positive controls.
describe("workspaces-pocg.32.1: server.ts hands the missions route its MissionStatusStore", () => {
  const WIRED = /^\s*c\.set\("missionStatusStore", deps\.missionStatusStore \?\? nodeMissionStatusStore\);$/m;
  it("population: exactly one context set of missionStatusStore, and it is the wired form", () => {
    const server = readFileSync(path.join(DAEMON, "src/server.ts"), "utf8");
    expect(server.match(/c\.set\("missionStatusStore"/g) ?? []).toHaveLength(1);
    expect(server).toMatch(WIRED);
    expect(server).toMatch(/^import \{ nodeMissionStatusStore \} from "\.\/adapters\/node-mission-status-store\.js";$/m);
  });
  it("positive controls: the pattern rejects a missing default and a hard-wired adapter", () => {
    expect('    c.set("missionStatusStore", deps.missionStatusStore ?? nodeMissionStatusStore);').toMatch(WIRED);
    expect('    c.set("missionStatusStore", deps.missionStatusStore);').not.toMatch(WIRED);
    expect('    c.set("missionStatusStore", nodeMissionStatusStore);').not.toMatch(WIRED);
  });
});
