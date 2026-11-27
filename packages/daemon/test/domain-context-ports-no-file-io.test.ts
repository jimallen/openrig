// workspaces-egy6.1 S3 (HEX-001, finding F002 of the egy6 review): the context-packs, agent-images and policies contexts do no file-system I/O itself.
// Each context reaches the disk only through the ports it declares in its own words; adapters in src/adapters/ implement them.
//
// Census (instrument: the TypeScript parser over every file the daemon build compiles under the three folders, helpers/fork-hexagonal-boundary.ts).
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DAEMON_ROOT, listDomainFiles, scanImports } from "./helpers/fork-hexagonal-boundary.js";

const FILE_IO = (specifier: string): boolean => ["node:fs", "fs", "node:fs/promises", "fs/promises", "tar"].includes(specifier);
const ERRNO = /ErrnoException|["'](ENOENT|EEXIST|ENOTDIR|EACCES|ELOOP)["']/;

// Interim list (exec-cos ruling 2026-11-27 05:38Z): the two path-safety-adjacent context-packs files move in S3b (verify-sec). It only shrinks:
// an entry that no longer imports node:fs must be deleted from here, and no file may be added.
const INTERIM_UNTIL_S3B = [
  "src/domain/context-packs/seat-recap-store.ts",
  "src/domain/context-packs/profile-source-resolver.ts",
] as const;

const CONTEXTS = [
  { folder: "src/domain/context-packs/", minFiles: 8, anchor: "src/domain/context-packs/seat-recap-store.ts" },
  { folder: "src/domain/agent-images/", minFiles: 5, anchor: "src/domain/agent-images/evidence-guard.ts" },
  { folder: "src/domain/policies/", minFiles: 9, anchor: "src/domain/policies/artifact-pool-helpers.ts" },
] as const;

describe.each(CONTEXTS)("the $folder context performs no file-system I/O itself", ({ folder, minFiles, anchor }) => {
  const all = listDomainFiles().filter((file) => file.startsWith(folder));
  const files = all.filter((file) => !(INTERIM_UNTIL_S3B as readonly string[]).includes(file));

  it("positive control: the census read the whole folder", () => {
    expect(all.length).toBeGreaterThanOrEqual(minFiles);
    expect(all).toContain(anchor);
  });

  it("no file imports node:fs, node:fs/promises or tar, by value or by type", () => {
    const hits = files.flatMap((file) =>
      scanImports(file, readFileSync(path.join(DAEMON_ROOT, file), "utf8")).edges
        .filter((edge) => FILE_IO(edge.specifier))
        .map((edge) => `${file}:${edge.line} ${edge.specifier}`));
    expect(hits).toEqual([]);
  });

  it("no file names an fs error code or NodeJS.ErrnoException", () => {
    const hits = files.flatMap((file) =>
      readFileSync(path.join(DAEMON_ROOT, file), "utf8").split("\n").flatMap((line, i) =>
        !/^\s*(\/\/|\*|\/\*)/.test(line) && ERRNO.test(line) ? [`${file}:${i + 1}`] : []));
    expect(hits).toEqual([]);
  });
});

describe("the interim list only shrinks", () => {
  const all = listDomainFiles();
  it.each(INTERIM_UNTIL_S3B)("%s still imports node:fs (delete the entry once it does not)", (file) => {
    expect(all).toContain(file);
    const specs = scanImports(file, readFileSync(path.join(DAEMON_ROOT, file), "utf8")).edges.map((edge) => edge.specifier);
    expect(specs.some(FILE_IO)).toBe(true);
  });
});

describe("the errno scan's own control", () => {
  it("finds an ErrnoException and a quoted error code, and skips neither", () => {
    expect(ERRNO.test("(err as NodeJS.ErrnoException).code === \"EEXIST\"")).toBe(true);
    expect(ERRNO.test("const code = 'ENOENT';")).toBe(true);
    expect(ERRNO.test("the path is absent")).toBe(false);
  });
});
