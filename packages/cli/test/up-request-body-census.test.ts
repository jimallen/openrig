// workspaces-ej8u: ONE body builder for every request that asks the daemon to bring a spec or bundle up (or to plan it), so a path cannot
// leave out the CLI version the daemon judges a bundle's min_cli_version against (the egy6.10 F1 gap, found again on rig_up and requirements).
import fs from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { getCliVersion } from "../src/commands/bundle.js";
import { buildUpBody } from "../src/up-request.js";

describe("buildUpBody", () => {
  it("adds the CLI version and skipVersionCheck=false to the caller's fields", () => {
    expect(buildUpBody({ sourceRef: "a.yaml", plan: true })).toEqual({ sourceRef: "a.yaml", plan: true, cliVersion: getCliVersion(), skipVersionCheck: false });
  });
  it("sends skipVersionCheck=true only when asked", () => {
    expect(buildUpBody({ sourceRef: "a.yaml" }, { skipVersionCheck: true })).toMatchObject({ skipVersionCheck: true });
    expect(buildUpBody({ sourceRef: "a.yaml" }, { skipVersionCheck: undefined })).toMatchObject({ skipVersionCheck: false });
  });
  it("the version fields cannot be overridden by the caller's fields", () => {
    expect(buildUpBody({ cliVersion: "99.0.0", skipVersionCheck: true })).toMatchObject({ cliVersion: getCliVersion(), skipVersionCheck: false });
  });
});

// Census: every place the CLI source posts to /api/up builds its body with buildUpBody. A post whose body argument is anything
// else (an inline object, a variable not built by the builder) is a path that can drop the version fields.
describe("every /api/up request in the CLI source goes through buildUpBody", () => {
  const SRC = nodePath.join(nodePath.dirname(fileURLToPath(import.meta.url)), "..", "src");
  const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(nodePath.join(dir, e.name)) : e.name.endsWith(".ts") ? [nodePath.join(dir, e.name)] : []));
  const ROUTE = /["']\/api\/up["']/g;
  const sites = files(SRC).flatMap((file) => {
    const text = fs.readFileSync(file, "utf-8");
    return [...text.matchAll(ROUTE)].map((m) => ({ file: nodePath.relative(SRC, file), line: text.slice(0, m.index).split("\n").length, after: text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 80) }));
  });

  it("finds the request sites (positive control: the measured population, per file)", () => {
    const perFile: Record<string, number> = {};
    for (const s of sites) perFile[s.file] = (perFile[s.file] ?? 0) + 1;
    expect(perFile).toEqual({ "commands/up.ts": 4, "mcp-server.ts": 1 });
  });

  it("each site's body argument is a buildUpBody(...) call or a variable the builder made", () => {
    const bad = sites.filter((s) => {
      const arg = s.after.replace(/\s+/g, " ");
      if (/^ ?, ?buildUpBody\(/.test(arg)) return false;
      // a variable: the same file must make it with the builder
      return !(/^ ?, ?body\b/.test(arg) && fs.readFileSync(nodePath.join(SRC, s.file), "utf-8").includes('const body = buildUpBody('));
    });
    expect(bad.map((s) => `${s.file}:${String(s.line)}`)).toEqual([]);
  });
});
