// workspaces-egy6.1 S2a (HEX-001, finding F002 of the egy6 review): the files context does no file-system I/O itself.
// Its reads, writes and path resolution go through ports the files context declares (domain/files/files-ports.ts); one node adapter implements them.
//
// Census (instrument: the TypeScript parser over every file the daemon build compiles under src/domain/files, helpers/fork-hexagonal-boundary.ts).
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DAEMON_ROOT, listDomainFiles, scanImports } from "./helpers/fork-hexagonal-boundary.js";

const FILE_IO = (specifier: string): boolean => ["node:fs", "fs", "node:fs/promises", "fs/promises"].includes(specifier);
const files = listDomainFiles().filter((file) => file.startsWith("src/domain/files/"));

describe("the files context performs no file-system I/O itself", () => {
  it("positive control: the census read the whole files folder", () => {
    expect(files.length).toBeGreaterThanOrEqual(4);
    expect(files).toContain("src/domain/files/path-safety.ts");
    expect(files).toContain("src/domain/files/file-write-service.ts");
  });

  it("no file under src/domain/files imports node:fs or node:fs/promises, by value or by type", () => {
    const hits = files.flatMap((file) =>
      scanImports(file, readFileSync(path.join(DAEMON_ROOT, file), "utf8")).edges
        .filter((edge) => FILE_IO(edge.specifier))
        .map((edge) => `${file}:${String(edge.line)} ${edge.specifier}`));
    expect(hits).toEqual([]);
  });

  const ERRNO = /ErrnoException|["'](ENOENT|EEXIST|ENOTDIR|EACCES|ELOOP)["']/;

  it("the errno scan finds an ErrnoException and a quoted error code, and skips neither (its own control)", () => {
    expect(ERRNO.test("(err as NodeJS.ErrnoException).code === \"EEXIST\"")).toBe(true);
    expect(ERRNO.test("the path is absent")).toBe(false);
  });

  it("no file under src/domain/files names an fs error code or NodeJS.ErrnoException", () => {
    const hits = files.flatMap((file) =>
      readFileSync(path.join(DAEMON_ROOT, file), "utf8").split("\n").flatMap((line, i) =>
        !/^\s*(\/\/|\*|\/\*)/.test(line) && ERRNO.test(line) ? [`${file}:${String(i + 1)}`] : []));
    expect(hits).toEqual([]);
  });
});
