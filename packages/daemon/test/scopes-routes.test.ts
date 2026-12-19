// SCOPES VIEW routes — wired through a Hono app with a fixture slices root.
import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scopesRoutes } from "../src/routes/scopes.js";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { must } from "./helpers/must.js";

function scaffold(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scopes-rt-"));
  const sliceDir = path.join(root, "release-x", "slices", "01-thing");
  fs.mkdirSync(path.join(sliceDir, "proof"), { recursive: true });
  fs.writeFileSync(path.join(sliceDir, "README.md"), `---
id: OPR.X.1
status: spec
stage: building
approved-spec-by: pm@x
approved-spec-at: 2026-08-06T10:00:00.000Z
---

# Slice 01 — thing

## Intent

Do the thing.

## Mini-requirements

1. It works.

## Proof contract

- [ ] Works — captured.
- [ ] Survives restart — captured.
`);
  fs.writeFileSync(path.join(sliceDir, "proof", "qa.md"), `---
artifact_type: qa
verdict: PASS
evidences:
  - "1"
---
x`);
  fs.writeFileSync(path.join(sliceDir, "PROGRESS.md"), "narrative only");
  return root;
}

function appWith(root: string): Hono<{ Variables: Record<string, unknown> }> {
  const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
  app.use("*", async (c, next) => {
    c.set("sliceIndexer", { isReady: () => true, slicesRoot: root });
    await next();
  });
  app.route("/api/scopes", scopesRoutes());
  return app;
}

describe("scopes routes", () => {
  it("overview + detail + narrative serve store-direct", async () => {
    const root = scaffold();
    const app = appWith(root);
    const overview = await (await app.request("/api/scopes")).json() as { missions: { mission: string; slices: { proof: { paired: number; total: number } }[] }[] };
    expect(must(overview.missions[0]).mission).toBe("release-x");
    expect(must(must(overview.missions[0]).slices[0]).proof).toEqual({ paired: 1, total: 2 });
    const detail = await (await app.request("/api/scopes/slice?mission=release-x&slice=01-thing")).json() as { intent: string; proofContract: { paired: boolean }[] };
    expect(detail.intent).toBe("Do the thing.");
    expect(detail.proofContract.map((p) => p.paired)).toEqual([true, false]);
    const narrative = await (await app.request("/api/scopes/narrative?mission=release-x&slice=01-thing")).json() as { content: string };
    expect(narrative.content).toBe("narrative only");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("R213 F1 + F2 HTTP pins: refuses symlinked README.md and proof files in both default and ?project= modes and refuses non-conforming segment names", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scopes-r213-"));
    try {
      const ws = path.join(tmp, "ws");
      const proj = path.join(ws, "proj");
      const missions = path.join(proj, "missions");
      const outside = path.join(tmp, "outside");
      fs.mkdirSync(outside, { recursive: true });
      const secretReadme = path.join(outside, "secret-readme.md");
      const secretProof = path.join(outside, "secret-proof.md");
      fs.writeFileSync(secretReadme, "---\nid: SECRET\n---\n# Secret\n\n## Intent\n\nSECRET-README\n");
      fs.writeFileSync(secretProof, '---\nartifact_type: qa\nverdict: PASS\nevidences:\n  - "1"\nmedia:\n  - SECRET-MEDIA\n---\nSECRET-PROOF\n');

      fs.mkdirSync(proj, { recursive: true });
      fs.writeFileSync(path.join(ws, "workspace.yaml"), "projects:\n  - id: proj\n    root: proj\n");
      fs.writeFileSync(path.join(proj, "project.yaml"), "metadata:\n  id: proj\n  name: Proj\n");
      fs.writeFileSync(path.join(proj, "SPEC.md"), "---\nid: proj\n---\n# Proj\n");

      const mReadme = path.join(missions, "m-readme");
      const mProof = path.join(missions, "m-proof");
      fs.mkdirSync(path.join(mReadme, "slices", "03-readme"), { recursive: true });
      fs.mkdirSync(path.join(mProof, "slices", "04-proof", "proof"), { recursive: true });
      fs.writeFileSync(path.join(mReadme, "SPEC.md"), "---\nid: m-readme\n---\n# M-readme\n");
      fs.writeFileSync(path.join(mProof, "SPEC.md"), "---\nid: m-proof\n---\n# M-proof\n");
      fs.symlinkSync(secretReadme, path.join(mReadme, "slices", "03-readme", "README.md"));
      fs.writeFileSync(
        path.join(mProof, "slices", "04-proof", "README.md"),
        "---\nid: S4\n---\n# S4\n\n## Proof contract\n\n- [ ] Item 1\n",
      );
      fs.symlinkSync(secretProof, path.join(mProof, "slices", "04-proof", "proof", "qa.md"));
      fs.mkdirSync(path.join(missions, "m 5"), { recursive: true });
      fs.mkdirSync(path.join(missions, "_under"), { recursive: true });

      const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
      app.use("*", async (c, next) => {
        c.set("fileIo", createNodeFileIo());
        c.set("settingsStore", {
          resolveOne: (key: string) => ({ value: key === "workspace.root" ? ws : path.join(ws, "workspace.yaml") }),
        });
        c.set("sliceIndexer", { isReady: () => true, slicesRoot: missions });
        await next();
      });
      app.route("/api/scopes", scopesRoutes());

      for (const suffix of ["", "&project=proj"]) {
        const sliceRes = await app.request(`/api/scopes/slice?mission=m-readme&slice=03-readme${suffix}`);
        expect(sliceRes.status, `symlinked README /slice (${suffix || "default"})`).toBe(409);
        const sliceText = await sliceRes.text();
        expect(sliceText).not.toContain("SECRET-README");

        const detailRes = await app.request(`/api/scopes?mission=m-readme&detail=1${suffix}`);
        expect(detailRes.status, `detail=1 (${suffix || "default"})`).toBe(suffix ? 409 : 200);
        const detailText = await detailRes.text();
        expect(detailText).not.toContain("SECRET-README");

        const proofRes = await app.request(`/api/scopes/slice?mission=m-proof&slice=04-proof${suffix}`);
        expect(proofRes.status, `symlinked proof file /slice (${suffix || "default"})`).toBe(200);
        const proofText = await proofRes.text();
        expect(proofText).not.toContain("SECRET-MEDIA");
        expect(proofText).not.toContain("SECRET-PROOF");
        const proofBody: unknown = JSON.parse(proofText);
        expect(proofBody).toMatchObject({ proof: { paired: 0, total: 1 } });

        const proofDetailRes = await app.request(`/api/scopes?mission=m-proof&detail=1${suffix}`);
        expect(proofDetailRes.status, `proof detail=1 (${suffix || "default"})`).toBe(200);
        const proofDetailText = await proofDetailRes.text();
        expect(proofDetailText).not.toContain("SECRET-MEDIA");
        expect(proofDetailText).not.toContain("SECRET-PROOF");
      }

      // F2 uniform ID rule: space and leading underscore refused in default mode too.
      expect((await app.request("/api/scopes?mission=m%205")).status).toBe(409);
      expect((await app.request("/api/scopes?mission=_under")).status).toBe(409);
      expect((await app.request("/api/scopes/slice?mission=m-proof&slice=05%20space")).status).toBe(400);
      expect((await app.request("/api/scopes/slice?mission=m-proof&slice=_s")).status).toBe(400);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
