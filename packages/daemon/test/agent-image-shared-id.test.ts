// workspaces-p646: an agent image id (name:version) that two library roots both hold names no one image. Scan keeps
// last-wins precedence for what the library shows, but an operation that changes an image by id must not pick a root:
// it refuses with image_ambiguous and touches neither image.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentImageLibraryService } from "../src/domain/agent-images/agent-image-library-service.js";
import { AgentImageError } from "../src/domain/agent-images/agent-image-types.js";
import { agentImagesRoutes } from "../src/routes/agent-images.js";
import { nodeImageShelf, nodeSpecLibrary } from "./helpers/agent-image-shelves.js";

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
    });
    lib.scan();
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  function app() {
    const a = new Hono<{ Variables: { agentImageLibrary: AgentImageLibraryService } }>();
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
    const refusal = refusalOf(() => lib.pin(SHARED_ID));
    expect(existsSync(join(workspaceImage, ".pinned"))).toBe(false);
    expect(existsSync(join(userImage, ".pinned"))).toBe(false);
    expect(refusal?.code).toBe("image_ambiguous");
  });

  it("unpin(id) refuses the shared id and unpins neither image", () => {
    writeFileSync(join(userImage, ".pinned"), "x\n");
    writeFileSync(join(workspaceImage, ".pinned"), "x\n");
    lib.scan();
    const refusal = refusalOf(() => lib.unpin(SHARED_ID));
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
    const body = (await res.json()) as { dryRun: boolean; deleted: string[]; errors: Array<{ imageId: string; error: string }> };
    expect(body.dryRun).toBe(false);
    expect(body.deleted).not.toContain(SHARED_ID);
    expect(body.errors).toContainEqual({ imageId: SHARED_ID, error: "image_ambiguous" });
  });

  it("once one copy leaves the library and it rescans, the id names one image again and pins it", () => {
    renameSync(join(userImage, "manifest.yaml"), join(userImage, "manifest.yaml.off"));
    lib.scan();
    lib.pin(SHARED_ID);
    expect(existsSync(join(workspaceImage, ".pinned"))).toBe(true);
  });

  it("an id only one root holds still pins (control)", () => {
    const only = writeImage(userRoot, "solo");
    lib.scan();
    lib.pin("agent-image:solo:1");
    expect(existsSync(join(only, ".pinned"))).toBe(true);
  });
});
