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

const CONTEXTS = [
  { folder: "src/domain/context-packs/", minFiles: 8, anchor: "src/domain/context-packs/seat-recap-store.ts" },
  { folder: "src/domain/agent-images/", minFiles: 5, anchor: "src/domain/agent-images/evidence-guard.ts" },
  { folder: "src/domain/policies/", minFiles: 9, anchor: "src/domain/policies/artifact-pool-helpers.ts" },
  // S3b: the seat recap chain builder sits beside the context-packs context and reads the same shelf; it is one file, so the prefix is its path.
  { folder: "src/domain/rebuild-priming-chain.ts", minFiles: 1, anchor: "src/domain/rebuild-priming-chain.ts" },
] as const;

describe.each(CONTEXTS)("the $folder context performs no file-system I/O itself", ({ folder, minFiles, anchor }) => {
  const all = listDomainFiles().filter((file) => file.startsWith(folder));
  const files = all;

  it("positive control: the census read the whole folder", () => {
    expect(all.length).toBeGreaterThanOrEqual(minFiles);
    expect(all).toContain(anchor);
  });

  it("no file imports node:fs, node:fs/promises or tar, by value or by type", () => {
    const hits = files.flatMap((file) =>
      scanImports(file, readFileSync(path.join(DAEMON_ROOT, file), "utf8")).edges
        .filter((edge) => FILE_IO(edge.specifier))
        .map((edge) => `${file}:${String(edge.line)} ${edge.specifier}`));
    expect(hits).toEqual([]);
  });

  it("no file names an fs error code or NodeJS.ErrnoException", () => {
    const hits = files.flatMap((file) =>
      readFileSync(path.join(DAEMON_ROOT, file), "utf8").split("\n").flatMap((line, i) =>
        !/^\s*(\/\/|\*|\/\*)/.test(line) && ERRNO.test(line) ? [`${file}:${String(i + 1)}`] : []));
    expect(hits).toEqual([]);
  });
});

describe("the errno scan's own control", () => {
  it("finds an ErrnoException and a quoted error code, and skips neither", () => {
    expect(ERRNO.test("(err as NodeJS.ErrnoException).code === \"EEXIST\"")).toBe(true);
    expect(ERRNO.test("const code = 'ENOENT';")).toBe(true);
    expect(ERRNO.test("the path is absent")).toBe(false);
  });
});
