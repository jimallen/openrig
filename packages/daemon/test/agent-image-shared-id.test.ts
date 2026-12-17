// workspaces-p646: an agent image id (name:version) that two library roots both hold names no one image. Scan keeps
// last-wins precedence for what the library shows, but an operation that changes an image by id must not pick a root:
// it refuses with image_ambiguous and touches neither image.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentImageLibraryService } from "../src/domain/agent-images/agent-image-library-service.js";
import { parseInstant } from "../src/domain/time-values.js";
import { AgentImageError } from "../src/domain/agent-images/agent-image-types.js";
import { agentImagesRoutes } from "../src/routes/agent-images.js";
import { nodeImageShelf, nodeSpecLibrary } from "./helpers/agent-image-shelves.js";
import { systemClock } from "../src/adapters/system-clock.js";

const SHARED_ID = "agent-image:shared:1";

function manifest(name: string): string {
  return `
name: ${name}
version: 1
runtime: claude-code
source_seat: x@y
source_session_id: sid
source_resume_token: tok
files: []
`;
}

function writeImage(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.yaml"), manifest(name));
  return dir;
}

describe("an image id two library roots share (workspaces-p646)", () => {
  let tmp: string;
  let userRoot: string;
  let workspaceRoot: string;
  let specRoot: string;
  let userImage: string;
  let workspaceImage: string;
  let lib: AgentImageLibraryService;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "agent-image-shared-id-"));
    userRoot = join(tmp, "user");
    workspaceRoot = join(tmp, "workspace");
    specRoot = join(tmp, "specs");
    for (const d of [userRoot, workspaceRoot, specRoot]) mkdirSync(d, { recursive: true });
    userImage = writeImage(userRoot, "shared");
    workspaceImage = writeImage(workspaceRoot, "shared");
    lib = new AgentImageLibraryService({
      shelf: nodeImageShelf,
      roots: [
        { path: userRoot, sourceType: "user_file" },
        { path: workspaceRoot, sourceType: "workspace" },
      ],
      clock: systemClock,
    });
    lib.scan();
  });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

  function app() {
    const a: Hono<{ Variables: { agentImageLibrary: AgentImageLibraryService } }> = new Hono();
    a.use("*", async (c, next) => {
      c.set("agentImageLibrary", lib);
      await next();
    });
    a.route("/api/agent-images", agentImagesRoutes({ specLibrary: nodeSpecLibrary, specRoots: () => [specRoot] }));
    return a;
  }

  function refusalOf(fn: () => void): AgentImageError | null {
    try {
      fn();
    } catch (err) {
      if (err instanceof AgentImageError) return err;
      throw err;
    }
    return null;
  }

  it("pin(id) refuses the shared id and pins neither image", () => {
    const refusal = refusalOf(() => { lib.pin(SHARED_ID); });
    expect(existsSync(join(workspaceImage, ".pinned"))).toBe(false);
    expect(existsSync(join(userImage, ".pinned"))).toBe(false);
    expect(refusal?.code).toBe("image_ambiguous");
  });

  it("unpin(id) refuses the shared id and unpins neither image", () => {
    writeFileSync(join(userImage, ".pinned"), "x\n");
    writeFileSync(join(workspaceImage, ".pinned"), "x\n");
    lib.scan();
    const refusal = refusalOf(() => { lib.unpin(SHARED_ID); });
    expect(existsSync(join(workspaceImage, ".pinned"))).toBe(true);
    expect(existsSync(join(userImage, ".pinned"))).toBe(true);
    expect(refusal?.code).toBe("image_ambiguous");
  });

  it("POST /library/:id/pin answers 409 image_ambiguous and pins neither image", async () => {
    const res = await app().request(`/api/agent-images/library/${encodeURIComponent(SHARED_ID)}/pin`, { method: "POST" });
    expect(existsSync(join(workspaceImage, ".pinned"))).toBe(false);
    expect(existsSync(join(userImage, ".pinned"))).toBe(false);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("image_ambiguous");
  });

  it("POST /library/:id/unpin answers 409 image_ambiguous and unpins neither image", async () => {
    writeFileSync(join(userImage, ".pinned"), "x\n");
    writeFileSync(join(workspaceImage, ".pinned"), "x\n");
    lib.scan();
    const res = await app().request(`/api/agent-images/library/${encodeURIComponent(SHARED_ID)}/unpin`, { method: "POST" });
    expect(existsSync(join(workspaceImage, ".pinned"))).toBe(true);
    expect(existsSync(join(userImage, ".pinned"))).toBe(true);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("image_ambiguous");
  });

  it("DELETE /library/:id?force=true answers 409 image_ambiguous and removes neither image", async () => {
    const res = await app().request(`/api/agent-images/library/${encodeURIComponent(SHARED_ID)}?force=true`, { method: "DELETE" });
    expect(existsSync(join(workspaceImage, "manifest.yaml"))).toBe(true);
    expect(existsSync(join(userImage, "manifest.yaml"))).toBe(true);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("image_ambiguous");
  });

  it("a forced prune removes neither image and reports the shared id as an error", async () => {
    const res = await app().request(`/api/agent-images/prune`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dryRun: false, force: true }),
    });
    expect(existsSync(join(workspaceImage, "manifest.yaml"))).toBe(true);
    expect(existsSync(join(userImage, "manifest.yaml"))).toBe(true);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { dryRun: boolean; deleted: string[]; errors: { imageId: string; error: string; message: string; details: unknown }[] };
    expect(body.dryRun).toBe(false);
    expect(body.deleted).not.toContain(SHARED_ID);
    // Tried once, though list() holds both copies; the error names both roots, as every other refusal does (p646 fix re-review).
    expect(body.errors).toEqual([{
      imageId: SHARED_ID,
      error: "image_ambiguous",
      message: `agent image '${SHARED_ID}' is held by 2 library roots (${userRoot}, ${workspaceRoot}); nothing was changed. Name the root, or remove or rename all but one copy.`,
      details: { id: SHARED_ID, roots: [userRoot, workspaceRoot], imageDirs: [userImage, workspaceImage] },
    }]);
  });

  it("once one copy leaves the library and it rescans, the id names one image again and pins it", () => {
    renameSync(join(userImage, "manifest.yaml"), join(userImage, "manifest.yaml.off"));
    lib.scan();
    lib.pin(SHARED_ID);
    expect(existsSync(join(workspaceImage, ".pinned"))).toBe(true);
  });

  // p646 review F1: every operation that takes an id refuses a shared id unless the caller names the exact root.
  it("get(id) refuses the shared id; given a root, it returns that root's image", () => {
    expect(refusalOf(() => lib.get(SHARED_ID))?.code).toBe("image_ambiguous");
    expect(lib.get(SHARED_ID, { root: userRoot })?.sourcePath).toBe(userImage);
    expect(lib.get(SHARED_ID, { root: workspaceRoot })?.sourcePath).toBe(workspaceImage);
  });

  it("getByNameVersion refuses the shared id; given a root, it returns that root's image", () => {
    expect(refusalOf(() => lib.getByNameVersion("shared", "1"))?.code).toBe("image_ambiguous");
    expect(lib.getByNameVersion("shared", "1", { root: userRoot })?.sourcePath).toBe(userImage);
  });

  it("list shows every copy of the shared id, each with its own root", () => {
    const copies = lib.list().filter((e) => e.id === SHARED_ID);
    expect(copies.map((e) => e.sourcePath).sort()).toEqual([userImage, workspaceImage].sort());
    expect(copies.map((e) => e.libraryRoot).sort()).toEqual([userRoot, workspaceRoot].sort());
  });

  it("recordConsumption(id) refuses the shared id and writes neither image's stats; given a root, it writes only that one", () => {
    const clock = { now: () => parseInstant("2026-12-01T12:00:00.000Z") };
    expect(refusalOf(() => { lib.recordConsumption(SHARED_ID, { clock }); })?.code).toBe("image_ambiguous");
    expect(existsSync(join(userImage, "stats.json"))).toBe(false);
    expect(existsSync(join(workspaceImage, "stats.json"))).toBe(false);
    lib.recordConsumption(SHARED_ID, { clock, root: userRoot });
    expect(existsSync(join(userImage, "stats.json"))).toBe(true);
    expect(existsSync(join(workspaceImage, "stats.json"))).toBe(false);
  });

  it("pin(id, root) pins only that root's image", () => {
    lib.pin(SHARED_ID, { root: userRoot });
    expect(existsSync(join(userImage, ".pinned"))).toBe(true);
    expect(existsSync(join(workspaceImage, ".pinned"))).toBe(false);
  });

  it("a root that is not one of the library's roots names no image", () => {
    expect(refusalOf(() => { lib.pin(SHARED_ID, { root: tmp }); })?.code).toBe("image_not_found");
    expect(lib.get(SHARED_ID, { root: tmp })).toBeNull();
  });

  it("GET /library/:id and its preview answer 409 image_ambiguous; with ?root= they answer that root's image", async () => {
    const id = encodeURIComponent(SHARED_ID);
    for (const path of [`/api/agent-images/library/${id}`, `/api/agent-images/library/${id}/preview`]) {
      const refused = await app().request(path);
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { error: string }).error).toBe("image_ambiguous");
    }
    const shown = await app().request(`/api/agent-images/library/${id}?root=${encodeURIComponent(userRoot)}`);
    expect(shown.status).toBe(200);
    expect(((await shown.json()) as { sourcePath: string }).sourcePath).toBe(userImage);
    const previewed = await app().request(`/api/agent-images/library/${id}/preview?root=${encodeURIComponent(workspaceRoot)}`);
    expect(previewed.status).toBe(200);
  });

  it("POST /library/:id/pin?root= pins only that root's image", async () => {
    const res = await app().request(`/api/agent-images/library/${encodeURIComponent(SHARED_ID)}/pin?root=${encodeURIComponent(workspaceRoot)}`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(existsSync(join(workspaceImage, ".pinned"))).toBe(true);
    expect(existsSync(join(userImage, ".pinned"))).toBe(false);
  });

  // p646 review F2: a mutation checks the roots as they are now, not the last scan.
  describe("a copy that appears in a second root after the last scan", () => {
    beforeEach(() => {
      renameSync(join(workspaceImage, "manifest.yaml"), join(workspaceImage, "manifest.yaml.off"));
      lib.scan(); // the library has seen only the user root's image
      renameSync(join(workspaceImage, "manifest.yaml.off"), join(workspaceImage, "manifest.yaml"));
    });

    it("pin(id) and unpin(id) refuse it and touch neither image", () => {
      expect(refusalOf(() => { lib.pin(SHARED_ID); })?.code).toBe("image_ambiguous");
      writeFileSync(join(userImage, ".pinned"), "x\n");
      expect(refusalOf(() => { lib.unpin(SHARED_ID); })?.code).toBe("image_ambiguous");
      expect(existsSync(join(userImage, ".pinned"))).toBe(true);
      expect(existsSync(join(workspaceImage, ".pinned"))).toBe(false);
    });

    it("recordConsumption(id) refuses it and writes neither image's stats", () => {
      expect(refusalOf(() => { lib.recordConsumption(SHARED_ID, { incrementForkCount: false }); })?.code).toBe("image_ambiguous");
      expect(existsSync(join(userImage, "stats.json"))).toBe(false);
    });

    it("HTTP pin and forced delete answer 409 and remove neither image", async () => {
      const id = encodeURIComponent(SHARED_ID);
      const pinned = await app().request(`/api/agent-images/library/${id}/pin`, { method: "POST" });
      const deleted = await app().request(`/api/agent-images/library/${id}?force=true`, { method: "DELETE" });
      expect([pinned.status, deleted.status]).toEqual([409, 409]);
      expect(existsSync(join(userImage, ".pinned"))).toBe(false);
      expect(existsSync(join(userImage, "manifest.yaml"))).toBe(true);
      expect(existsSync(join(workspaceImage, "manifest.yaml"))).toBe(true);
    });
  });

  it("an id only one root holds still pins (control)", () => {
    const only = writeImage(userRoot, "solo");
    lib.scan();
    lib.pin("agent-image:solo:1");
    expect(existsSync(join(only, ".pinned"))).toBe(true);
  });
});
