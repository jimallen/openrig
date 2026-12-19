// workspaces-43k2.95 (U18 F238): Pure domain unit tests for ScopeViewProjectionService —
// uniform identifier validation, root containment across both ?project= and default-workspace
// modes, mission/slice/narrative projection, and thin-route boundary — zero HTTP/Hono, zero disk.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ScopeViewProjectionService,
  createContainedProofFs,
  createContainedScopeFs,
  isValidScopeSegment,
} from "../src/domain/scope/scope-view-service.js";
import type { ScopeFsDeps } from "../src/domain/scope/scope-view-projection.js";
import type { ProofReadFs } from "../src/domain/proof/ports.js";
import type { ProjectRead, ProjectReader } from "../src/domain/workspace/ports.js";
import { projectMission } from "../src/domain/workspace/project-read.js";

function buildMemoryDirs(files: Record<string, string>, extraDirs: readonly string[] = []): Map<string, Set<string>> {
  const dirs: Map<string, Set<string>> = new Map();
  const add = (dir: string, child: string) => {
    let set = dirs.get(dir);
    if (!set) {
      set = new Set();
      dirs.set(dir, set);
    }
    set.add(child);
  };
  const register = (p: string, isDir: boolean) => {
    if (isDir && !dirs.has(p)) dirs.set(p, new Set());
    let cur = p;
    let parent = path.dirname(cur);
    while (parent !== cur) {
      add(parent, path.basename(cur));
      cur = parent;
      parent = path.dirname(cur);
    }
  };
  for (const f of Object.keys(files)) register(f, false);
  for (const d of extraDirs) register(d, true);
  return dirs;
}

function makeMemoryEnv(opts: {
  files: Record<string, string>;
  extraDirs?: readonly string[];
  realPaths?: Record<string, string>;
}): { fs: ScopeFsDeps; proofFs: ProofReadFs; reader: ProjectReader } {
  const files = opts.files;
  const realPaths = opts.realPaths ?? {};
  const dirs = buildMemoryDirs(files, opts.extraDirs);
  const exists = (p: string) => p in files || dirs.has(p) || p in realPaths;
  const isDirectory = (p: string) => !(p in files) && (dirs.has(p) || (p in realPaths && dirs.has(realPaths[p] ?? "")));
  const resolveReal = (p: string): string => {
    if (p in realPaths) return realPaths[p] ?? p;
    for (const [link, target] of Object.entries(realPaths)) {
      if (p.startsWith(`${link}/`)) return `${target}${p.slice(link.length)}`;
    }
    return p;
  };
  const readText = (p: string): string | null => {
    if (p in files) return files[p] ?? null;
    const real = resolveReal(p);
    return real in files ? (files[real] ?? null) : null;
  };
  const listDir = (p: string): string[] => {
    const set = dirs.get(p) ?? dirs.get(resolveReal(p));
    return set ? [...set].sort() : [];
  };

  const fs: ScopeFsDeps = {
    exists,
    isDirectory,
    listDir,
    readFile: readText,
    readBytes: (p) => {
      const text = readText(p);
      return text === null ? null : Buffer.from(text, "utf8");
    },
    realpath: (p) => {
      if (!exists(p)) throw new Error(`ENOENT: ${p}`);
      return resolveReal(p);
    },
  };

  const proofFs: ProofReadFs = {
    exists,
    isDirectory,
    isFile: (p) => p in files,
    isSymbolicLink: (p) => p in realPaths,
    listDir,
    readFile: readText,
    readBytes: (p) => {
      const text = readText(p);
      return text === null ? null : Buffer.from(text, "utf8");
    },
    realpath: (p) => {
      if (!exists(p)) throw new Error(`ENOENT: ${p}`);
      return resolveReal(p);
    },
  };

  const reader: ProjectReader = {
    exists,
    realPath: (p) => (exists(p) ? resolveReal(p) : undefined),
    readBytes: (p) => {
      const text = readText(p);
      if (text === null) return { kind: "unreadable", absent: true, message: `ENOENT: ${p}` };
      return { kind: "read", bytes: new TextEncoder().encode(text) };
    },
    readDirectory: (p) => {
      const set = dirs.get(p) ?? dirs.get(resolveReal(p));
      if (!set) return { kind: "unreadable", absent: true, message: `ENOENT dir: ${p}` };
      return {
        kind: "listed",
        entries: [...set].sort().map((name) => {
          const child = path.join(p, name);
          const kind = child in realPaths ? "other" : isDirectory(child) ? "directory" : "file";
          return { name, kind };
        }),
      };
    },
  };

  return { fs, proofFs, reader };
}

const SLICE_README = `---
id: OPR.U18.1
status: spec
stage: building
---

# Slice 01 — Uniform containment

## Intent

Keep reads inside root.

## Mini-requirements

1. Enforce root containment.

## Proof contract

- [ ] Works.
`;

describe("ScopeViewProjectionService (workspaces-43k2.95 U18 F238)", () => {
  it("validates mission and slice identifiers uniformly for both default-workspace and selected-project queries", () => {
    const env = makeMemoryEnv({
      files: {
        "/ws/proj/SPEC.md": "---\nid: proj\n---\n# Proj\n",
        "/ws/proj/missions/m1/SPEC.md": "---\nid: m1\n---\n# M1\n",
        "/ws/proj/missions/m1/slices/01-ok/SPEC.md": SLICE_README,
      },
    });
    const service = new ScopeViewProjectionService({
      fs: env.fs,
      proofFs: env.proofFs,
      projectReader: () => env.reader,
      validateProjectMission: (project, mission) => projectMission(env.reader, project, mission),
    });
    const selected: ProjectRead = {
      id: "proj",
      root: "/ws/proj",
      name: "Proj",
      sourcePath: "/ws/proj/SPEC.md",
      missionsRoot: "/ws/proj/missions",
    };

    expect(isValidScopeSegment("release-7")).toBe(true);
    expect(isValidScopeSegment("../escape")).toBe(false);
    expect(isValidScopeSegment(".hidden")).toBe(false);
    expect(isValidScopeSegment("a/b")).toBe(false);

    for (const sel of [null, selected]) {
      for (const badMission of ["../escape", "a/b", ".hidden", "m 5", "_under"]) {
        expect(() =>
          service.readMission({ missionsRoot: "/ws/proj/missions", mission: badMission, wantDetail: false, selectedProject: sel }),
        ).toThrow("Invalid mission directory");
        expect(() =>
          service.readSlice({ missionsRoot: "/ws/proj/missions", mission: badMission, slice: "01-ok", selectedProject: sel }),
        ).toThrow("Invalid mission directory");
        expect(() =>
          service.readNarrative({ missionsRoot: "/ws/proj/missions", mission: badMission, slice: "01-ok", selectedProject: sel }),
        ).toThrow("Invalid mission directory");
      }

      for (const badSlice of ["../secret", "a/b", ".hidden", "05 space", "_s"]) {
        expect(
          service.readSlice({ missionsRoot: "/ws/proj/missions", mission: "m1", slice: badSlice, selectedProject: sel }),
        ).toEqual({ ok: false, error: "invalid_slice" });
        expect(
          service.readNarrative({ missionsRoot: "/ws/proj/missions", mission: "m1", slice: badSlice, selectedProject: sel }),
        ).toEqual({ ok: false, error: "invalid_slice" });
      }
      expect(
        service.readSlice({ missionsRoot: "/ws/proj/missions", mission: "m1", slice: undefined, selectedProject: sel }),
      ).toEqual({ ok: false, error: "missing_params" });
    }
  });

  it("refuses non-conforming on-disk mission and slice names (space or leading underscore) uniformly in overview and mission detail (F2)", () => {
    const env = makeMemoryEnv({
      files: {
        "/ws/missions/m 5/SPEC.md": "---\nid: m5\n---\n# M5\n",
        "/ws/missions/_under/SPEC.md": "---\nid: under\n---\n# Under\n",
        "/ws/missions/m1/SPEC.md": "---\nid: m1\n---\n# M1\n",
        "/ws/missions/m1/slices/05 space/SPEC.md": SLICE_README,
        "/ws/missions/m1/slices/_s/SPEC.md": SLICE_README,
        "/ws/missions/m1/slices/01-ok/SPEC.md": SLICE_README,
      },
    });
    const service = new ScopeViewProjectionService({ fs: env.fs, proofFs: env.proofFs });
    const overview = service.listMissions({ missionsRoot: "/ws/missions", wantDetail: true, selectedProject: null });
    expect(overview.missions.find((m) => m.mission === "m 5")?.error).toContain("Invalid mission directory");
    expect(overview.missions.find((m) => m.mission === "_under")?.error).toContain("Invalid mission directory");
    const m1 = overview.missions.find((m) => m.mission === "m1");
    expect(m1?.slices.find((s) => s.dirName === "05 space")?.error).toContain("Invalid slice directory");
    expect(m1?.slices.find((s) => s.dirName === "_s")?.error).toContain("Invalid slice directory");
    expect(m1?.slices.find((s) => s.dirName === "01-ok")?.error).toBeUndefined();
  });

  it("R213 F1: refuses symlinked README.md, symlinked proof/, and symlinked proof files inside an in-root slice in both default and project modes", () => {
    const outsideReadme = `---\nid: OPR.SECRET\nstatus: spec\n---\n# Secret\n\n## Intent\n\nSECRET-README\n\n## Proof contract\n\n- [ ] Secret item\n`;
    const outsideProofDrop = `---\nartifact_type: qa\nverdict: PASS\nevidences:\n  - "1"\nmedia:\n  - SECRET-PROOF-MEDIA\n---\nSECRET-PROOF-BODY\n`;
    const env = makeMemoryEnv({
      files: {
        "/outside/secret-readme.md": outsideReadme,
        "/outside/secret-proof.md": outsideProofDrop,
        "/ws/proj/SPEC.md": "---\nid: proj\n---\n# Proj\n",
        "/ws/proj/missions/m-readme/SPEC.md": "---\nid: m-readme\n---\n# M-readme\n",
        "/ws/proj/missions/m-readme/slices/03-readme/README.md": "placeholder-never-read",
        "/ws/proj/missions/m-proof/SPEC.md": "---\nid: m-proof\n---\n# M-proof\n",
        "/ws/proj/missions/m-proof/slices/04-proof-file/README.md": SLICE_README,
        "/ws/proj/missions/m-proof/slices/04-proof-file/proof/qa.md": "placeholder-never-read",
        "/ws/proj/missions/m-proof/slices/05-proof-dir/README.md": SLICE_README,
      },
      extraDirs: [
        "/outside/proof-dir",
        "/ws/proj/missions/m-proof/slices/05-proof-dir/proof",
      ],
      realPaths: {
        "/ws/proj/missions/m-readme/slices/03-readme/README.md": "/outside/secret-readme.md",
        "/ws/proj/missions/m-proof/slices/04-proof-file/proof/qa.md": "/outside/secret-proof.md",
        "/ws/proj/missions/m-proof/slices/05-proof-dir/proof": "/outside/proof-dir",
      },
    });
    const service = new ScopeViewProjectionService({
      fs: env.fs,
      proofFs: env.proofFs,
      projectReader: () => env.reader,
      validateProjectMission: (project, mission) => projectMission(env.reader, project, mission),
    });
    const selected: ProjectRead = {
      id: "proj",
      root: "/ws/proj",
      name: "Proj",
      sourcePath: "/ws/proj/SPEC.md",
      missionsRoot: "/ws/proj/missions",
    };

    for (const sel of [null, selected]) {
      // Symlinked README.md on /slice must fail closed (never leak SECRET-README).
      expect(() =>
        service.readSlice({ missionsRoot: "/ws/proj/missions", mission: "m-readme", slice: "03-readme", selectedProject: sel }),
      ).toThrow(/outside (?:scope root|selected project)/i);

      // Symlinked README.md on detail=1: default mode returns an error row; selected-project mode
      // fails closed at projectMission with ProjectReadError; neither leaks SECRET-README.
      if (sel) {
        expect(() =>
          service.readMission({ missionsRoot: "/ws/proj/missions", mission: "m-readme", wantDetail: true, selectedProject: sel }),
        ).toThrow(/outside selected project/i);
      } else {
        const readmeMission = service.readMission({
          missionsRoot: "/ws/proj/missions",
          mission: "m-readme",
          wantDetail: true,
          selectedProject: null,
        });
        expect(readmeMission.ok).toBe(true);
        if (readmeMission.ok) {
          const readmeRow = readmeMission.view.slices.find((s) => s.dirName === "03-readme");
          expect(readmeRow?.error).toMatch(/outside scope root/i);
          expect(JSON.stringify(readmeMission.view)).not.toContain("SECRET-README");
        }
      }

      // Symlinked proof/ directory on /slice must fail closed.
      expect(() =>
        service.readSlice({ missionsRoot: "/ws/proj/missions", mission: "m-proof", slice: "05-proof-dir", selectedProject: sel }),
      ).toThrow(/outside (?:scope root|selected project)/i);

      // Symlinked proof/qa.md inside an in-root slice must never be read (paired=0, no drops, no SECRET-PROOF).
      const proofFileSlice = service.readSlice({
        missionsRoot: "/ws/proj/missions",
        mission: "m-proof",
        slice: "04-proof-file",
        selectedProject: sel,
      });
      expect(proofFileSlice.ok).toBe(true);
      if (proofFileSlice.ok) {
        expect(proofFileSlice.detail.proof).toEqual({ paired: 0, total: 1 });
        expect(proofFileSlice.detail.proofContract[0]?.drops).toEqual([]);
        expect(JSON.stringify(proofFileSlice.detail)).not.toContain("SECRET-PROOF");
      }

      // detail=1 view turns symlinked proof/ into an error row and never reads symlinked proof/qa.md.
      const proofMission = service.readMission({
        missionsRoot: "/ws/proj/missions",
        mission: "m-proof",
        wantDetail: true,
        selectedProject: sel,
      });
      expect(proofMission.ok).toBe(true);
      if (proofMission.ok) {
        const proofDirRow = proofMission.view.slices.find((s) => s.dirName === "05-proof-dir");
        expect(proofDirRow?.error).toMatch(/outside (?:scope root|selected project)/i);
        const proofFileRow = proofMission.view.slices.find((s) => s.dirName === "04-proof-file");
        expect(proofFileRow?.proof).toEqual({ paired: 0, total: 1 });
        expect(JSON.stringify(proofMission.view)).not.toContain("SECRET-PROOF");
      }
    }
  });

  it("R217 F1 + R219 N2: refuses symlinked mission.yaml, member slice.yaml, and member README.md escaping root in readMissionReadiness across summary/detail and both modes", () => {
    const outsideMissionYaml = "kind: mission\nmetadata:\n  status: SENT-MISSIONYAML\n";
    const outsideSliceYaml = "kind: slice\nmetadata:\n  id: SENT-SLICEYAML\n";
    const outsideMemberReadme = "---\nid: member-1\nstatus: in-progress\n---\n# Member\n\n## Proof Contract\n- [ ] SENT-MEMBER-ITEM\n";
    const validCompositionMissionYaml =
      "kind: mission\nmetadata:\n  status: active\ncomposition:\n  slices:\n    - ref: slices/01-member/slice.yaml\n      order: 1\n";
    const inRootSliceYaml = "kind: slice\nmetadata:\n  id: member-1\n";
    const env = makeMemoryEnv({
      files: {
        "/outside/evil-mission.yaml": outsideMissionYaml,
        "/outside/evil-slice.yaml": outsideSliceYaml,
        "/outside/evil-member-readme.md": outsideMemberReadme,
        "/ws/missions/m-myaml/SPEC.md": "---\nid: m-myaml\n---\n# M-myaml\n",
        "/ws/missions/m-myaml/mission.yaml": outsideMissionYaml,
        "/ws/missions/m-myaml/slices/01-ok/README.md": SLICE_README,
        "/ws/missions/m-member/SPEC.md": "---\nid: m-member\n---\n# M-member\n",
        "/ws/missions/m-member/mission.yaml": validCompositionMissionYaml,
        "/ws/missions/m-member/slices/01-member/README.md": SLICE_README,
        "/ws/missions/m-member/slices/01-member/slice.yaml": outsideSliceYaml,
        "/ws/missions/m-member-readme/SPEC.md": "---\nid: m-member-readme\n---\n# M-member-readme\n",
        "/ws/missions/m-member-readme/mission.yaml": validCompositionMissionYaml,
        "/ws/missions/m-member-readme/slices/01-member/slice.yaml": inRootSliceYaml,
        "/ws/missions/m-member-readme/slices/01-member/README.md": outsideMemberReadme,
        "/ws/missions/m-ok/SPEC.md": "---\nid: m-ok\n---\n# M-ok\n",
        "/ws/missions/m-ok/mission.yaml": "kind: mission\nmetadata:\n  status: active\ncomposition:\n  slices: []\n",
        "/ws/missions/m-ok/slices/01-ok/README.md": SLICE_README,
      },
      realPaths: {
        "/ws/missions/m-myaml/mission.yaml": "/outside/evil-mission.yaml",
        "/ws/missions/m-member/slices/01-member/slice.yaml": "/outside/evil-slice.yaml",
        "/ws/missions/m-member-readme/slices/01-member/README.md": "/outside/evil-member-readme.md",
      },
    });
    const readPaths: string[] = [];
    const spyingProofFs: ProofReadFs = {
      ...env.proofFs,
      readFile: (p) => {
        readPaths.push(p);
        return env.proofFs.readFile(p);
      },
    };
    const selected: ProjectRead = {
      id: "proj",
      name: "proj",
      root: "/ws",
      sourcePath: "/ws/SPEC.md",
      missionsRoot: "/ws/missions",
    };
    const service = new ScopeViewProjectionService({
      fs: env.fs,
      proofFs: spyingProofFs,
      projectReader: () => env.reader,
      validateProjectMission: (project, mission) => projectMission(env.reader, project, mission),
    });

    for (const sel of [null, selected]) {
      for (const wantDetail of [false, true]) {
        const res = service.readMission({
          missionsRoot: "/ws/missions",
          mission: "m-myaml",
          wantDetail,
          selectedProject: sel,
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(JSON.stringify(res.view)).not.toContain("SENT-MISSIONYAML");
          expect(res.view.readiness?.historicalStatus).toBeNull();
          expect(res.view.readiness?.state).toBe("unknown");
          expect(res.view.readiness?.issues.join(" ")).toMatch(/outside (?:scope root|selected project)/i);
        }

        // Valid composition.slices shape: symlinked slice.yaml is caught by validateMissionComposition (not schema-vacuous).
        const memberRes = service.readMission({
          missionsRoot: "/ws/missions",
          mission: "m-member",
          wantDetail,
          selectedProject: sel,
        });
        expect(memberRes.ok).toBe(true);
        if (memberRes.ok) {
          expect(JSON.stringify(memberRes.view)).not.toContain("SENT-SLICEYAML");
          expect(memberRes.view.readiness?.state).toBe("unknown");
          expect(memberRes.view.readiness?.issues.join(" ")).not.toContain("composition.slices must be a list");
          expect(memberRes.view.readiness?.issues.join(" ")).toMatch(/symlink/i);
        }

        // Valid composition + in-root slice.yaml + symlinked member README.md:
        // - In default mode, containedProofFs blocks the outside read in readSliceReadiness (zero sentinel).
        // - In selected-project mode, validateProjectMission refuses the mission outright (outside selected project).
        if (sel === null) {
          const memberReadmeRes = service.readMission({
            missionsRoot: "/ws/missions",
            mission: "m-member-readme",
            wantDetail,
            selectedProject: sel,
          });
          expect(memberReadmeRes.ok).toBe(true);
          if (memberReadmeRes.ok) {
            expect(JSON.stringify(memberReadmeRes.view)).not.toContain("SENT-MEMBER-ITEM");
            expect(memberReadmeRes.view.readiness?.state).toBe("unknown");
            expect(memberReadmeRes.view.readiness?.slices).toHaveLength(1);
            expect(memberReadmeRes.view.readiness?.slices[0]?.readiness.state).toBe("unknown");
            expect(memberReadmeRes.view.readiness?.slices[0]?.readiness.issues.join(" ")).toMatch(/outside scope root/i);
          }
        } else {
          expect(() =>
            service.readMission({
              missionsRoot: "/ws/missions",
              mission: "m-member-readme",
              wantDetail,
              selectedProject: sel,
            }),
          ).toThrow(/outside selected project/i);
        }
      }

      const overview = service.listMissions({
        missionsRoot: "/ws/missions",
        wantDetail: false,
        selectedProject: sel,
      });
      expect(JSON.stringify(overview)).not.toContain("SENT-MISSIONYAML");
      expect(JSON.stringify(overview)).not.toContain("SENT-SLICEYAML");
      expect(JSON.stringify(overview)).not.toContain("SENT-MEMBER-ITEM");
      const okMission = overview.missions.find((m) => m.mission === "m-ok");
      expect(okMission?.readiness?.historicalStatus).toBe("active");
    }
    expect(readPaths).not.toContain("/ws/missions/m-myaml/mission.yaml");
    expect(readPaths).not.toContain("/ws/missions/m-member/slices/01-member/slice.yaml");
    expect(readPaths).not.toContain("/ws/missions/m-member-readme/slices/01-member/README.md");
  });

  it("R219 N1: createContainedProofFs enforces ancestor-manifest exemption guards (symlinked ancestor project.yaml, non-manifest ancestor file, and no project-mode exemption)", () => {
    const env = makeMemoryEnv({
      files: {
        "/outside/evil-project.yaml": "proofPolicy:\n  judges:\n    - evil-judge\n",
        "/ws/project.yaml": "proofPolicy:\n  judges:\n    - good-judge\n",
        "/ws/secrets.txt": "TOP-SECRET-ANCESTOR-FILE",
        "/ws/sub/project.yaml": "proofPolicy:\n  judges:\n    - evil-judge\n",
        "/ws/sub/missions/m1/SPEC.md": "---\nid: m1\n---\n# M1\n",
        "/ws/proj/SPEC.md": "---\nid: proj\n---\n# Proj\n",
        "/ws/proj/missions/m1/SPEC.md": "---\nid: m1\n---\n# M1\n",
      },
      realPaths: {
        "/ws/sub/project.yaml": "/outside/evil-project.yaml",
      },
    });
    const readPaths: string[] = [];
    const spyingProofFs: ProofReadFs = {
      ...env.proofFs,
      readFile: (p) => {
        readPaths.push(p);
        return env.proofFs.readFile(p);
      },
    };

    // Guard 1 (kills P6): a symlinked ancestor project.yaml above missions root is refused in default mode.
    const defaultSub = createContainedProofFs(spyingProofFs, "/ws/sub/missions", null, null);
    expect(() => defaultSub.readFile("/ws/sub/project.yaml")).toThrow(/outside scope root/i);

    // Guard 2 (kills P5): a non-manifest file above missions root is refused in default mode.
    const defaultWs = createContainedProofFs(spyingProofFs, "/ws/missions", null, null);
    expect(() => defaultWs.readFile("/ws/secrets.txt")).toThrow(/outside scope root/i);

    // Guard 3 (kills P7): selected-project mode has NO ancestor-manifest exemption above selected.root.
    const selected: ProjectRead = {
      id: "proj",
      name: "proj",
      root: "/ws/proj",
      sourcePath: "/ws/proj/SPEC.md",
      missionsRoot: "/ws/proj/missions",
    };
    const projectContained = createContainedProofFs(spyingProofFs, selected.root, selected, env.reader);
    expect(() => projectContained.readFile("/ws/project.yaml")).toThrow(/outside selected project/i);

    expect(readPaths).not.toContain("/ws/sub/project.yaml");
    expect(readPaths).not.toContain("/ws/secrets.txt");
    expect(readPaths).not.toContain("/ws/project.yaml");

    // Control: regular in-folder ancestor project.yaml IS readable in default mode.
    expect(defaultWs.readFile("/ws/project.yaml")).toContain("good-judge");
  });

  it("R217 N2/N7: readBytes throws fail-closed on escaping proof and non-proof files without reading outside bytes", () => {
    const env = makeMemoryEnv({
      files: {
        "/outside/secret.md": "OUTSIDE-BYTES-SECRET",
        "/ws/missions/m1/slices/01-ok/README.md": "OUTSIDE-BYTES-SECRET",
        "/ws/missions/m1/slices/01-ok/proof/evidence.md": "OUTSIDE-BYTES-SECRET",
        "/ws/missions/m1/slices/01-ok/proof/in-root.md": "IN-ROOT-BYTES",
      },
      realPaths: {
        "/ws/missions/m1/slices/01-ok/README.md": "/outside/secret.md",
        "/ws/missions/m1/slices/01-ok/proof/evidence.md": "/outside/secret.md",
      },
    });
    let scopeReadBytesCalls = 0;
    let proofReadBytesCalls = 0;
    const spyingScopeFs: ScopeFsDeps = {
      ...env.fs,
      readBytes: (p) => {
        scopeReadBytesCalls += 1;
        return env.fs.readBytes ? env.fs.readBytes(p) : null;
      },
    };
    const spyingProofFs: ProofReadFs = {
      ...env.proofFs,
      readBytes: (p) => {
        proofReadBytesCalls += 1;
        return env.proofFs.readBytes ? env.proofFs.readBytes(p) : null;
      },
    };
    const selected: ProjectRead = {
      id: "proj",
      name: "proj",
      root: "/ws",
      sourcePath: "/ws/SPEC.md",
      missionsRoot: "/ws/missions",
    };

    for (const sel of [null, selected]) {
      const root = sel ? sel.root : "/ws/missions";
      const reader = sel ? env.reader : null;
      const containedScope = createContainedScopeFs(spyingScopeFs, root, sel, reader);
      const containedProof = createContainedProofFs(spyingProofFs, root, sel, reader);

      // Escaping direct proof file throws on readBytes (kills N2 and N7) rather than returning null or reading bytes.
      expect(() => containedScope.readBytes?.("/ws/missions/m1/slices/01-ok/proof/evidence.md")).toThrow(/outside (?:scope root|selected project)/i);
      expect(() => containedScope.readBytes?.("/ws/missions/m1/slices/01-ok/README.md")).toThrow(/outside (?:scope root|selected project)/i);
      expect(() => containedProof.readBytes?.("/ws/missions/m1/slices/01-ok/proof/evidence.md")).toThrow(/outside (?:scope root|selected project)/i);
      expect(() => containedProof.readBytes?.("/ws/missions/m1/slices/01-ok/README.md")).toThrow(/outside (?:scope root|selected project)/i);
    }
    expect(scopeReadBytesCalls).toBe(0);
    expect(proofReadBytesCalls).toBe(0);

    // Control: in-root readBytes returns exact bytes.
    const containedScope = createContainedScopeFs(spyingScopeFs, "/ws/missions", null, null);
    const containedProof = createContainedProofFs(spyingProofFs, "/ws/missions", null, null);
    expect(Buffer.from(containedScope.readBytes?.("/ws/missions/m1/slices/01-ok/proof/in-root.md") ?? []).toString("utf8")).toBe("IN-ROOT-BYTES");
    expect(Buffer.from(containedProof.readBytes?.("/ws/missions/m1/slices/01-ok/proof/in-root.md") ?? []).toString("utf8")).toBe("IN-ROOT-BYTES");
  });

  it("refuses symlink path escapes in default-workspace mode across mission, slice, narrative, and overview listing", () => {
    const env = makeMemoryEnv({
      files: {
        "/outside/secret/SPEC.md": SLICE_README,
        "/outside/secret/PROGRESS.md": "TOP SECRET",
        "/ws/missions/m1/SPEC.md": "---\nid: m1\n---\n# M1\n",
        "/ws/missions/m1/slices/01-ok/SPEC.md": SLICE_README,
        "/ws/missions/m1/slices/01-ok/PROGRESS.md": "ok narrative",
      },
      extraDirs: ["/outside/secret", "/ws/missions/escaped-mission", "/ws/missions/m1/slices/escaped-slice"],
      realPaths: {
        "/ws/missions/escaped-mission": "/outside/secret",
        "/ws/missions/m1/slices/escaped-slice": "/outside/secret",
        "/ws/missions/m1/slices/01-ok/PROGRESS.md": "/outside/secret/PROGRESS.md",
      },
    });
    const service = new ScopeViewProjectionService({
      fs: env.fs,
      proofFs: env.proofFs,
    });

    // Direct mission / slice / narrative reads targeting symlink escapes must fail closed.
    expect(() =>
      service.readMission({ missionsRoot: "/ws/missions", mission: "escaped-mission", wantDetail: true, selectedProject: null }),
    ).toThrow(/outside scope root/i);
    expect(() =>
      service.readSlice({ missionsRoot: "/ws/missions", mission: "m1", slice: "escaped-slice", selectedProject: null }),
    ).toThrow(/outside scope root/i);
    expect(() =>
      service.readNarrative({ missionsRoot: "/ws/missions", mission: "m1", slice: "01-ok", selectedProject: null }),
    ).toThrow(/outside scope root/i);

    // Overview listing isolates escaping mission and escaping slice as error entries without leaking outside content.
    const overview = service.listMissions({ missionsRoot: "/ws/missions", wantDetail: true, selectedProject: null });
    const escapedMission = overview.missions.find((m) => m.mission === "escaped-mission");
    expect(escapedMission?.error).toContain("outside scope root");
    expect(escapedMission?.slices).toEqual([]);

    const healthyMission = overview.missions.find((m) => m.mission === "m1");
    const escapedSlice = healthyMission?.slices.find((s) => s.dirName === "escaped-slice");
    expect(escapedSlice?.error).toContain("outside scope root");
    // 01-ok also fails its inline narrative read because PROGRESS.md symlink escapes root (no secret leak).
    const okSlice = healthyMission?.slices.find((s) => s.dirName === "01-ok");
    expect(okSlice?.error).toContain("outside scope root");
    expect(JSON.stringify(overview)).not.toContain("TOP SECRET");
  });

  it("projects summary vs detail mission views, inline narrative, slice detail, and not-found results cleanly", () => {
    const env = makeMemoryEnv({
      files: {
        "/ws/missions/m1/SPEC.md": "---\nid: m1\n---\n# M1\n",
        "/ws/missions/m1/slices/01-ok/SPEC.md": SLICE_README,
        "/ws/missions/m1/slices/01-ok/PROGRESS.md": "in-root narrative",
      },
    });
    const service = new ScopeViewProjectionService({ fs: env.fs, proofFs: env.proofFs });

    const summaryRes = service.readMission({ missionsRoot: "/ws/missions", mission: "m1", wantDetail: false, selectedProject: null });
    expect(summaryRes.ok).toBe(true);
    if (!summaryRes.ok) throw new Error("expected ok");
    expect(summaryRes.view.mission).toBe("m1");
    expect(summaryRes.view.slices).toHaveLength(1);
    expect("intent" in (summaryRes.view.slices[0] ?? {})).toBe(false);
    expect("narrative" in (summaryRes.view.slices[0] ?? {})).toBe(false);

    const detailRes = service.readMission({ missionsRoot: "/ws/missions", mission: "m1", wantDetail: true, selectedProject: null });
    expect(detailRes.ok).toBe(true);
    if (!detailRes.ok) throw new Error("expected ok");
    const firstDetail = detailRes.view.slices[0];
    expect(firstDetail && "narrative" in firstDetail ? firstDetail.narrative : null).toBe("in-root narrative");
    expect(firstDetail && "intent" in firstDetail ? firstDetail.intent : null).toBe("Keep reads inside root.");

    const sliceRes = service.readSlice({ missionsRoot: "/ws/missions", mission: "m1", slice: "01-ok", selectedProject: null });
    expect(sliceRes.ok).toBe(true);
    if (sliceRes.ok) expect(sliceRes.detail.intent).toBe("Keep reads inside root.");

    const narRes = service.readNarrative({ missionsRoot: "/ws/missions", mission: "m1", slice: "01-ok", selectedProject: null });
    expect(narRes).toEqual({
      ok: true,
      path: "/ws/missions/m1/slices/01-ok/PROGRESS.md",
      content: "in-root narrative",
    });

    expect(
      service.readMission({ missionsRoot: "/ws/missions", mission: "absent", wantDetail: false, selectedProject: null }),
    ).toEqual({ ok: false, error: "mission_not_found", mission: "absent" });
    expect(
      service.readSlice({ missionsRoot: "/ws/missions", mission: "m1", slice: "absent", selectedProject: null }),
    ).toEqual({ ok: false, error: "slice_not_found", mission: "m1", slice: "absent" });
    expect(
      service.readNarrative({ missionsRoot: "/ws/missions", mission: "m1", slice: "absent", selectedProject: null }),
    ).toEqual({ ok: false, error: "narrative_not_found" });
  });

  it("keeps routes/scopes.ts a thin HTTP adapter delegating to ScopeViewProjectionService without node:fs or realFs", () => {
    const daemonRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const routeSource = readFileSync(path.join(daemonRoot, "src/routes/scopes.ts"), "utf8");
    expect(routeSource).toContain("ScopeViewProjectionService");
    expect(routeSource).toContain("nodeScopeFs");
    expect(routeSource).not.toMatch(/from\s+["']node:fs["']/);
    expect(routeSource).not.toMatch(/from\s+["']node:path["']/);
    expect(routeSource).not.toContain("realFs");
    expect(routeSource).not.toContain("workSource");
    expect(routeSource).not.toContain("insideProject");
    expect(routeSource).not.toContain("projectSliceScope");
    expect(routeSource).not.toContain("readMissionReadiness");
  });
});
