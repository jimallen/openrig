// workspaces-43k2.50.10 (F315): the profile route's refusals and its default work context, pinned EXACTLY at the base before the
// decision moved into domain/context-packs/default-work-context.ts. Every status, error code and message; the order the refusals
// take when more than one applies; and the atoms, altitudes and provenance the default project -> mission -> slice (and seat)
// context adds on the legacy and the named-profile paths. Green at release-7 fe55b1e46 and unchanged after the move.

import { createNodeProfileSourceShelf } from "../src/adapters/node-profile-source-shelf.js";
import { createLibraryProfileSource } from "../src/adapters/library-profile-source.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ContextPackLibraryService } from "../src/domain/context-packs/context-pack-library-service.js";
import { contextPacksRoutes } from "../src/routes/context-packs.js";
import { nodeContextPackShelf } from "./helpers/context-pack-shelves.js";
import type { ProfileSourceShelf } from "../src/domain/context-packs/profile-source-ports.js";
import { systemClock } from "../src/adapters/system-clock.js";

interface ProfileRouteEnv { Variables: { contextPackLibrary: ContextPackLibraryService; profileSourceShelf: ProfileSourceShelf; libraryProfileSource: ProfileSourceShelf } }

const WELCOME_ATOM = `
  - id: welcome
    address: "walk.md#welcome"
    taxonomy: world
    situations: [fresh, handover]
    purpose: depth
    order: 1
    priority: core`;

const HEADER = `
name: world-install
version: "1"
taxonomy: world
files:
  - { path: walk.md, role: world }
atoms:${WELCOME_ATOM}`;

const PROFILES = `
profiles:
  - id: work
    situations: [fresh]
    runtimes: [claude]
    phases:
      - id: world
        atoms: [welcome]
      - id: work-context
        context: [project, mission, seat, slice]
  - id: seat-only
    situations: [fresh, handover]
    runtimes: [claude, codex]
    phases:
      - id: world
        atoms: [welcome]
      - id: seat
        context: [seat]
  - id: mission-only
    situations: [fresh, handover]
    runtimes: [claude, codex]
    phases:
      - id: world
        atoms: [welcome]
      - id: mission
        context: [mission]`;

const RESERVED = (id: string) => `
  - id: ${id}
    address: "walk.md#welcome"
    taxonomy: world
    situations: [fresh]
    purpose: depth
    order: 2
    priority: core`;

const PACKS: Record<string, string> = {
  world: HEADER + PROFILES,
  plain: HEADER,
  "legacy-clash": HEADER + RESERVED("legacy-default-mission-spec"),
  "profile-clash": HEADER + RESERVED("profile-slice-spec") + PROFILES,
};

interface Piece { atomId: string; address: string; sourceKind: string; altitude?: string; source?: string; text: string }
interface ProfileBody { pieces: Piece[]; warnings: string[]; phases?: { id: string; pieces: Piece[] }[] }

describe("profile route default work context — exact parity (43k2.50.10)", () => {
  let tmp: string;
  let workspace: string;
  let app: Hono<ProfileRouteEnv>;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "f315-parity-"));
    const libRoot = join(tmp, "lib");
    for (const [name, manifest] of Object.entries(PACKS)) {
      const packDir = join(libRoot, "packs", name);
      mkdirSync(packDir, { recursive: true });
      writeFileSync(join(packDir, "manifest.yaml"), manifest);
      writeFileSync(join(packDir, "walk.md"), "## Welcome\nhello world");
    }
    const seatDir = join(tmp, "topology", "rigs", "r1", "seats", "s1");
    mkdirSync(seatDir, { recursive: true });
    writeFileSync(join(seatDir, "LEARNED.md"), "learned sentinel");
    workspace = join(tmp, "workspace");
    const missionDir = join(workspace, "missions", "m1");
    const sliceDir = join(missionDir, "slices", "s-1");
    mkdirSync(sliceDir, { recursive: true });
    writeFileSync(join(workspace, "SPEC.md"), "project spec");
    writeFileSync(join(workspace, "INTENT.md"), "project intent");
    writeFileSync(join(workspace, "A.md"), "context a");
    writeFileSync(join(workspace, "B.md"), "context b");
    writeFileSync(join(missionDir, "SPEC.md"), "mission spec");
    writeFileSync(join(missionDir, "mission.yaml"), "arrangement: yes");
    writeFileSync(join(missionDir, "PROGRESS.md"), "mission progress");
    writeFileSync(join(sliceDir, "SPEC.md"), "slice spec");
    writeFileSync(join(sliceDir, "PROGRESS.md"), "slice progress");
    vi.stubEnv("OPENRIG_TOPOLOGY_ROOT", join(tmp, "topology"));
    vi.stubEnv("OPENRIG_WORKSPACE_ROOT", workspace);
    vi.stubEnv("OPENRIG_WORKSPACE_SLICES_ROOT", join(workspace, "missions"));
    const lib = new ContextPackLibraryService({ shelf: nodeContextPackShelf, roots: [{ path: libRoot, sourceType: "user_file" }], clock: systemClock });
    lib.scan();
    app = new Hono<ProfileRouteEnv>();
    app.use("*", async (c, next) => {
      c.set("contextPackLibrary", lib);
      c.set("profileSourceShelf", createNodeProfileSourceShelf());
      c.set("libraryProfileSource", createLibraryProfileSource(nodeContextPackShelf));
      await next();
    });
    app.route("/api/context-packs", contextPacksRoutes());
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  const get = async (pack: string, qs: string): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await app.request(`/api/context-packs/library/by-ref/profile?ref=${encodeURIComponent(`packs/${pack}`)}&${qs}`);
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const getProfile = async (pack: string, qs: string): Promise<{ status: number; body: ProfileBody }> => {
    const res = await app.request(`/api/context-packs/library/by-ref/profile?ref=${encodeURIComponent(`packs/${pack}`)}&${qs}`);
    return { status: res.status, body: await res.json() as ProfileBody };
  };
  const SEGMENT_RULE = "([A-Za-z0-9][A-Za-z0-9._-]{0,63})";

  describe("profile selection", () => {
    it("an unknown profile is a 400 naming the available ids, or (none)", async () => {
      expect(await get("world", "situation=fresh&runtime=claude&profile=nope")).toEqual({
        status: 400,
        body: { error: "profile_not_found", message: "pack 'packs/world' declares no profile 'nope' — available: work, seat-only, mission-only" },
      });
      expect(await get("plain", "situation=fresh&runtime=claude&profile=nope")).toEqual({
        status: 400,
        body: { error: "profile_not_found", message: "pack 'packs/plain' declares no profile 'nope' — available: (none)" },
      });
    });

    it("situation is checked before runtime", async () => {
      expect(await get("world", "situation=handover&runtime=codex&profile=work")).toEqual({
        status: 400,
        body: { error: "profile_situation_mismatch", message: "profile 'work' does not apply to situation 'handover'" },
      });
      expect(await get("world", "situation=fresh&runtime=codex&profile=work")).toEqual({
        status: 400,
        body: { error: "profile_runtime_mismatch", message: "profile 'work' does not apply to runtime 'codex'" },
      });
    });

    it("profile refusals come before seat-parameter refusals", async () => {
      expect((await get("world", "situation=fresh&runtime=claude&profile=nope&rig=r1")).body["error"]).toBe("profile_not_found");
    });
  });

  describe("seat and work parameters, in precedence order", () => {
    const INVALID_SEAT = { status: 400, body: { error: "invalid_seat_params", message: `rig and seat must BOTH be single bounded segments ${SEGMENT_RULE}` } };

    it("rig without seat, seat without rig, and an unbounded segment are one refusal", async () => {
      expect(await get("world", "situation=fresh&runtime=claude&rig=r1")).toEqual(INVALID_SEAT);
      expect(await get("world", "situation=fresh&runtime=claude&seat=s1")).toEqual(INVALID_SEAT);
      expect(await get("world", "situation=fresh&runtime=claude&rig=r1&seat=..")).toEqual(INVALID_SEAT);
      expect(await get("world", "situation=fresh&runtime=claude&rig=&seat=s1")).toEqual(INVALID_SEAT);
    });

    it("invalid seat parameters win over a profile's missing context", async () => {
      expect(await get("world", "situation=fresh&runtime=claude&profile=work&rig=r1")).toEqual(INVALID_SEAT);
    });

    it("a profile needing seat context names it before work context", async () => {
      expect(await get("world", "situation=fresh&runtime=claude&profile=work")).toEqual({
        status: 400,
        body: { error: "profile_context_missing", message: "profile 'work' needs seat context; pass both rig and seat" },
      });
    });

    it("a profile needing work context needs both mission and slice", async () => {
      const missing = {
        status: 400,
        body: { error: "profile_context_missing", message: "profile 'work' needs situated project/mission/task context; pass both mission and slice" },
      };
      expect(await get("world", "situation=fresh&runtime=claude&profile=work&rig=r1&seat=s1")).toEqual(missing);
      expect(await get("world", "situation=fresh&runtime=claude&profile=work&rig=r1&seat=s1&mission=m1")).toEqual(missing);
      expect(await get("world", "situation=fresh&runtime=claude&profile=mission-only&mission=m1")).toEqual({
        status: 400,
        body: { error: "profile_context_missing", message: "profile 'mission-only' needs situated project/mission/task context; pass both mission and slice" },
      });
    });

    it("the work-context refusal comes before mission_required and the segment checks", async () => {
      expect((await get("world", "situation=fresh&runtime=claude&profile=work&rig=r1&seat=s1&slice=..")).body["error"]).toBe("profile_context_missing");
    });

    it("slice without mission is mission_required, ahead of an invalid slice", async () => {
      const required = { status: 400, body: { error: "mission_required", message: "slice requires an exact mission selection; the legacy work hierarchy is project -> mission -> slice" } };
      expect(await get("plain", "situation=fresh&runtime=claude&slice=s-1")).toEqual(required);
      expect(await get("plain", "situation=fresh&runtime=claude&slice=..")).toEqual(required);
    });

    it("an invalid slice is named before an invalid mission", async () => {
      expect(await get("plain", "situation=fresh&runtime=claude&mission=..&slice=..")).toEqual({
        status: 400,
        body: { error: "invalid_slice_param", message: `slice must be a single bounded segment ${SEGMENT_RULE}` },
      });
      expect(await get("plain", "situation=fresh&runtime=claude&mission=..&slice=s-1")).toEqual({
        status: 400,
        body: { error: "invalid_mission_param", message: `mission must be a single bounded segment ${SEGMENT_RULE}` },
      });
      expect(await get("plain", "situation=fresh&runtime=claude&mission=..")).toEqual({
        status: 400,
        body: { error: "invalid_mission_param", message: `mission must be a single bounded segment ${SEGMENT_RULE}` },
      });
    });

    it("mission alone, with no authored work atom and no profile, is slice_required", async () => {
      expect(await get("plain", "situation=fresh&runtime=claude&mission=m1")).toEqual({
        status: 400,
        body: {
          error: "slice_required",
          message: "pack 'packs/plain' declares no project: or mission: atoms, so --mission alone would be a no-op; pass the exact --slice to request the legacy default work walk",
        },
      });
    });

    it("mission alone under a selected profile is not slice_required", async () => {
      const res = await get("world", "situation=fresh&runtime=claude&profile=seat-only&rig=r1&seat=s1&mission=m1");
      expect(res.status).toBe(200);
    });

    it("the default walk is fresh-only, checked before the workspace layout", async () => {
      vi.stubEnv("OPENRIG_WORKSPACE_SLICES_ROOT", join(tmp, "elsewhere"));
      expect(await get("plain", "situation=handover&runtime=claude&mission=m1&slice=s-1")).toEqual({
        status: 400,
        body: { error: "legacy_default_fresh_only", message: "the bounded legacy default work walk is available only for a fresh profile" },
      });
    });

    it("the default walk requires slices_root = <workspace.root>/missions", async () => {
      const elsewhere = join(tmp, "elsewhere");
      vi.stubEnv("OPENRIG_WORKSPACE_SLICES_ROOT", elsewhere);
      expect(await get("plain", "situation=fresh&runtime=claude&mission=m1&slice=s-1")).toEqual({
        status: 422,
        body: { error: "legacy_workspace_required", message: `legacy default composition requires workspace.slices_root to be <workspace.root>/missions; got ${elsewhere}` },
      });
    });

    it("the layout check runs before the reserved-id check", async () => {
      vi.stubEnv("OPENRIG_WORKSPACE_SLICES_ROOT", join(tmp, "elsewhere"));
      expect((await get("legacy-clash", "situation=fresh&runtime=claude&mission=m1&slice=s-1")).body["error"]).toBe("legacy_workspace_required");
    });

    it("a pack declaring a reserved default atom id is refused, per path prefix", async () => {
      expect(await get("legacy-clash", "situation=fresh&runtime=claude&mission=m1&slice=s-1")).toEqual({
        status: 422,
        body: { error: "default_atom_conflict", message: "pack 'packs/legacy-clash' already declares reserved atom id 'legacy-default-mission-spec'" },
      });
      expect(await get("profile-clash", "situation=fresh&runtime=claude&profile=work&rig=r1&seat=s1&mission=m1&slice=s-1")).toEqual({
        status: 422,
        body: { error: "default_atom_conflict", message: "pack 'packs/profile-clash' already declares reserved atom id 'profile-slice-spec'" },
      });
      // The legacy prefix is not reserved on the profile path, and the profile prefix not on the legacy path.
      expect((await get("legacy-clash", "situation=fresh&runtime=claude&profile=nope")).body["error"]).toBe("profile_not_found");
      expect((await get("profile-clash", "situation=fresh&runtime=claude&mission=m1&slice=s-1")).status).toBe(200);
    });
  });

  describe("the composed default work context", () => {
    const project = (body: string) => { writeFileSync(join(workspace, "project.yaml"), body); };
    const view = (pieces: Piece[]) => pieces.map(({ atomId, address, sourceKind, altitude, source, text }) => ({ atomId, address, sourceKind, altitude, source, text }));

    it("legacy path: the baseline project -> mission -> slice walk follows the pack's atoms", async () => {
      const res = await getProfile("plain", "situation=fresh&runtime=claude&mission=m1&slice=s-1");
      expect(res.status).toBe(200);
      const body = res.body;
      expect(view(body.pieces)).toEqual([
        { atomId: "welcome", address: "walk.md#welcome", sourceKind: "library", altitude: undefined, source: undefined, text: "## Welcome\nhello world" },
        { atomId: "legacy-default-project-spec", address: "project:SPEC.md", sourceKind: "project", altitude: "project", source: "default", text: "project spec" },
        { atomId: "legacy-default-mission-spec", address: "mission:SPEC.md", sourceKind: "mission", altitude: "mission", source: "default", text: "mission spec" },
        { atomId: "legacy-default-slice-spec", address: "mission:slices/s-1/SPEC.md", sourceKind: "mission", altitude: "slice", source: "default", text: "slice spec" },
      ]);
      expect(body.warnings).toEqual([]);
    });

    it("legacy path: project.yaml intent and context are taken in order, with manifest provenance", async () => {
      project("install:\n  intent: INTENT.md\n  context: [A.md, B.md]\n");
      const body = (await getProfile("plain", "situation=fresh&runtime=claude&mission=m1&slice=s-1")).body;
      expect(view(body.pieces).slice(1)).toEqual([
        { atomId: "legacy-default-project-spec", address: "project:INTENT.md", sourceKind: "project", altitude: "project", source: "manifest", text: "project intent" },
        { atomId: "legacy-default-project-context-1", address: "project:A.md", sourceKind: "project", altitude: "project", source: "manifest", text: "context a" },
        { atomId: "legacy-default-project-context-2", address: "project:B.md", sourceKind: "project", altitude: "project", source: "manifest", text: "context b" },
        { atomId: "legacy-default-mission-spec", address: "mission:SPEC.md", sourceKind: "mission", altitude: "mission", source: "default", text: "mission spec" },
        { atomId: "legacy-default-slice-spec", address: "mission:slices/s-1/SPEC.md", sourceKind: "mission", altitude: "slice", source: "default", text: "slice spec" },
      ]);
      expect(body.warnings).toEqual([]);
    });

    it("invalid project.yaml install values are ignored with these exact warnings, and the baseline is kept", async () => {
      project("install:\n  intent: /abs/INTENT.md\n  context: [A.md, ../B.md]\n");
      const body = (await getProfile("plain", "situation=fresh&runtime=claude&mission=m1&slice=s-1")).body;
      expect(body.warnings).toEqual([
        "project.yaml: optional install.intent must be a relative Markdown address; ignored the invalid value and kept the baseline work install.",
        "project.yaml: optional install.context must be a list of relative Markdown addresses; ignored the invalid value and kept the baseline work install.",
      ]);
      expect(body.pieces.map((piece) => piece.atomId)).toEqual(["welcome", "legacy-default-project-spec", "legacy-default-mission-spec", "legacy-default-slice-spec"]);
      expect(body.pieces[1]).toMatchObject({ address: "project:SPEC.md", source: "default" });
    });

    it.each([
      ["a non-Markdown intent", "install:\n  intent: INTENT.txt\n", 1],
      ["a non-string intent", "install:\n  intent: 7\n", 1],
      ["a context that is not a list", "install:\n  context: A.md\n", 1],
      ["an empty-segment context", "install:\n  context: [\"a//A.md\"]\n", 1],
      ["a null intent is a value too", "install:\n  intent: null\n", 1],
      ["a scalar document", "just text\n", 0],
      ["an empty document", "", 0],
      ["install that is not a map", "install: 5\n", 0],
    ] as const)("project.yaml with %s yields %i warning(s)", async (_label, text, count) => {
      project(text);
      const res = await getProfile("plain", "situation=fresh&runtime=claude&mission=m1&slice=s-1");
      expect(res.status).toBe(200);
      expect(res.body.warnings).toHaveLength(count);
    });

    it("profile path: seat, project, mission and slice context arrive in the profile's phase with their default atoms", async () => {
      project("install:\n  context: [A.md]\n");
      const res = await getProfile("world", "situation=fresh&runtime=claude&profile=work&rig=r1&seat=s1&mission=m1&slice=s-1");
      expect(res.status).toBe(200);
      const body = res.body;
      expect(body.phases?.map((phase) => [phase.id, phase.pieces.map((piece) => piece.atomId)])).toEqual([
        ["world", ["welcome"]],
        ["work-context", [
          "profile-project-spec", "profile-project-context-1",
          "profile-mission-spec", "profile-mission-arrangement", "profile-mission-progress",
          "profile-seat-learned",
          "profile-slice-spec", "profile-slice-progress",
        ]],
      ]);
      expect(view(body.pieces).slice(1)).toEqual([
        { atomId: "profile-project-spec", address: "project:SPEC.md", sourceKind: "project", altitude: "project", source: "default", text: "project spec" },
        { atomId: "profile-project-context-1", address: "project:A.md", sourceKind: "project", altitude: "project", source: "manifest", text: "context a" },
        { atomId: "profile-mission-spec", address: "mission:SPEC.md", sourceKind: "mission", altitude: "mission", source: "default", text: "mission spec" },
        { atomId: "profile-mission-arrangement", address: "mission:mission.yaml", sourceKind: "mission", altitude: "mission", source: "default", text: "arrangement: yes" },
        { atomId: "profile-mission-progress", address: "mission:PROGRESS.md", sourceKind: "mission", altitude: "mission", source: "default", text: "mission progress" },
        { atomId: "profile-seat-learned", address: "seat:LEARNED.md", sourceKind: "seat", altitude: "seat", source: "default", text: "learned sentinel" },
        { atomId: "profile-slice-spec", address: "mission:slices/s-1/SPEC.md", sourceKind: "mission", altitude: "slice", source: "default", text: "slice spec" },
        { atomId: "profile-slice-progress", address: "mission:slices/s-1/PROGRESS.md", sourceKind: "mission", altitude: "slice", source: "default", text: "slice progress" },
      ]);
      expect(body.warnings).toEqual([]);
    });

    it("seat parameters without a profile add no seat atom to a legacy compose", async () => {
      const body = (await getProfile("plain", "situation=fresh&runtime=claude&rig=r1&seat=s1")).body;
      expect(body.pieces.map((piece) => piece.atomId)).toEqual(["welcome"]);
    });
  });
});
