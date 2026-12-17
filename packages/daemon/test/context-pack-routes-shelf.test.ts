// workspaces-egy6.1 S3 (verify-qa F001): the context-pack routes read a pack's files through the library's shelf, never the host
// path directly. Each route below is driven with an in-memory ContextPackShelf that owns every byte; a route that still reached for
// the disk would answer ENOENT for these virtual paths.

import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { contextPacksRoutes } from "../src/routes/context-packs.js";
import { ContextPackLibraryService } from "../src/domain/context-packs/context-pack-library-service.js";
import type { ContextPackShelf } from "../src/domain/context-packs/context-pack-ports.js";
import { createLibraryProfileSource } from "../src/adapters/library-profile-source.js";
import { createNodeProfileSourceShelf } from "../src/adapters/node-profile-source-shelf.js";
import type { ProfileSourceShelf } from "../src/domain/context-packs/profile-source-ports.js";
import { systemClock } from "../src/adapters/system-clock.js";

interface RoutesEnv { Variables: { contextPackLibrary: ContextPackLibraryService; profileSourceShelf: ProfileSourceShelf; libraryProfileSource: ProfileSourceShelf } }

const ROOT = "/virtual/context-packs";
const PACK_DIR = `${ROOT}/alpha`;
const MANIFEST = "name: alpha\nversion: 1\ntaxonomy: mission\nfiles:\n  - path: a.md\n    role: source\n";

/** A shelf holding one pack, `alpha`, whose member `a.md` is `memberText`; `manifestText` is its manifest. Every other member is absent. */
function shelfHolding(memberText: string, manifestText: string = MANIFEST): ContextPackShelf {
  return {
    rootPlace: () => ({ kind: "one" }),
    rootExists: (path) => path === ROOT,
    subdirectoryNames: (path) => (path === ROOT ? ["alpha"] : []),
    hasManifest: (path) => path === PACK_DIR,
    physicalLocation: (path) => path,
    readManifestText: (packDir) => {
      if (packDir !== PACK_DIR) throw new Error(`no manifest at ${packDir}`);
      return manifestText;
    },
    readFileText: (path) => {
      if (path !== `${PACK_DIR}/a.md`) throw new Error(`no such member ${path}`);
      return memberText;
    },
    factsOf: () => ({ sizeBytes: memberText.length, modifiedMs: 5_000 }),
    removePack: () => { return; },
    sourceExists: () => false,
    entryAt: (path) => (path === ROOT || path === PACK_DIR ? "directory" : path === `${PACK_DIR}/a.md` ? "present" : "absent"),
    readSource: () => ({ kind: "failed", message: "missing" }),
    placementOf: () => "free",
    namespaceSegment: () => "absent",
    placePack: () => ({ kind: "placed" }),
  };
}

function appOver(shelf: ContextPackShelf): Hono<RoutesEnv> {
  // The profile route reads library atoms over the same shelf the library service holds; tree atoms through the node shelf.
  const library = new ContextPackLibraryService({ roots: [{ path: ROOT, sourceType: "user_file" }], shelf, clock: systemClock });
  library.scan();
  const app: Hono<RoutesEnv> = new Hono();
  app.use("*", async (c, next) => {
    c.set("contextPackLibrary", library);
    c.set("libraryProfileSource", createLibraryProfileSource(shelf));
    c.set("profileSourceShelf", createNodeProfileSourceShelf());
    await next();
  });
  app.route("/api/context-packs", contextPacksRoutes());
  return app;
}

describe("context-pack routes read through the library's shelf", () => {
  it("preview answers 200 with the shelf's member content", async () => {
    const response = await appOver(shelfHolding("SHELF_MEMBER_CONTENT")).request("/api/context-packs/library/by-ref/preview?ref=alpha");
    const body = (await response.json()) as { bundleText?: string; missingFiles?: unknown[]; error?: string };
    expect(body.error).toBeUndefined();
    expect(response.status).toBe(200);
    expect(body.bundleText).toContain("SHELF_MEMBER_CONTENT");
    expect(body.missingFiles).toEqual([]);
  });

  it("pieces answers 200 with the shelf's member content", async () => {
    const response = await appOver(shelfHolding("SHELF_PIECE")).request("/api/context-packs/library/by-ref/pieces?ref=alpha");
    const body = (await response.json()) as { pieces?: { path: string; content: string }[]; missingFiles?: unknown[] };
    expect(response.status).toBe(200);
    expect(body.pieces).toEqual([{ path: "a.md", role: "source", content: "SHELF_PIECE" }]);
    expect(body.missingFiles).toEqual([]);
  });

  it("resolve-address returns the shelf's text for a file of the pack", async () => {
    const response = await appOver(shelfHolding("SHELF_FILE_TEXT")).request(`/api/context-packs/library/resolve-address?address=${encodeURIComponent("alpha/a.md")}`);
    const raw = await response.text();
    expect(response.status, raw).toBe(200);
    expect(raw).toContain("SHELF_FILE_TEXT");
  });

  it("profile reads the pack manifest from the shelf: a manifest with no atoms is the named no_atoms refusal, not an unreadable file", async () => {
    const response = await appOver(shelfHolding("x")).request("/api/context-packs/library/by-ref/profile?ref=alpha&situation=fresh&runtime=claude");
    const body = (await response.json()) as { error?: string; message?: string };
    expect(response.status).toBe(422);
    expect(body.error).toBe("no_atoms");
  });

  it("profile composes a library atom from the shelf", async () => {
    const manifest = `${MANIFEST}atoms:\n  - id: welcome\n    address: a.md\n    taxonomy: mission\n    situations: [fresh]\n    purpose: depth\n    order: 1\n    priority: core\n`;
    const response = await appOver(shelfHolding("SHELF_PROFILE_TEXT", manifest)).request("/api/context-packs/library/by-ref/profile?ref=alpha&situation=fresh&runtime=claude");
    const body = await response.json() as { pieces?: { text: string }[]; error?: string; message?: string };
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.pieces?.map((piece) => piece.text)).toEqual(["SHELF_PROFILE_TEXT"]);
  });

  it("control: a member the shelf does not hold is reported missing by pieces, not read from the host", async () => {
    const shelf: ContextPackShelf = { ...shelfHolding("x"), readFileText: () => { throw new Error("not on the shelf"); } };
    const response = await appOver(shelf).request("/api/context-packs/library/by-ref/pieces?ref=alpha");
    const body = (await response.json()) as { pieces?: unknown[]; missingFiles?: { path: string }[] };
    expect(response.status).toBe(200);
    expect(body.pieces).toEqual([]);
    expect(body.missingFiles).toEqual([{ path: "a.md", role: "source" }]);
  });
});
