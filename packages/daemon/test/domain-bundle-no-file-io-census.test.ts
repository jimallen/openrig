// workspaces-egy6.1 S1 (HEX-001, finding F002 of the egy6 review): the bundle context does no file-system or archive I/O itself.
// Its reads, writes and the tar container go through ports the bundle context declares; adapters in src/adapters/ implement them.
//
// Census (instrument: the TypeScript parser over every file the daemon build compiles under src/domain/bundle, helpers/fork-hexagonal-boundary.ts).
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DAEMON_ROOT, listDomainFiles, scanImports } from "./helpers/fork-hexagonal-boundary.js";

const FILE_IO = (specifier: string): boolean => ["node:fs", "fs", "node:fs/promises", "fs/promises", "tar"].includes(specifier);
const files = listDomainFiles().filter((file) => file.startsWith("src/domain/bundle/"));

describe("the bundle context performs no file-system or archive I/O itself", () => {
  it("positive control: the census read the whole bundle folder", () => {
    expect(files.length).toBeGreaterThan(15);
    expect(files).toContain("src/domain/bundle/bundle-archive.ts");
  });

  it("no file under src/domain/bundle imports node:fs, node:fs/promises or tar, by value or by type", () => {
    const hits = files.flatMap((file) =>
      scanImports(file, readFileSync(path.join(DAEMON_ROOT, file), "utf8")).edges
        .filter((edge) => FILE_IO(edge.specifier))
        .map((edge) => `${file}:${String(edge.line)} ${edge.specifier}`));
    expect(hits).toEqual([]);
  });

  // build-arch R2: absence is a port answer (`kind: "absent"`), not an fs error the domain catches by code.
  const ERRNO = /ErrnoException|["'](ENOENT|EEXIST|ENOTDIR|EACCES|ELOOP)["']/;

  it("the errno scan finds an ErrnoException and a quoted error code, and skips neither (its own control)", () => {
    expect(ERRNO.test("(err as NodeJS.ErrnoException).code === \"ENOENT\"")).toBe(true);
    expect(ERRNO.test("const code = 'ELOOP';")).toBe(true);
    expect(ERRNO.test("the path is absent")).toBe(false);
  });

  it("no file under src/domain/bundle names an fs error code or NodeJS.ErrnoException", () => {
    const hits = files.flatMap((file) =>
      readFileSync(path.join(DAEMON_ROOT, file), "utf8").split("\n").flatMap((line, i) =>
        !/^\s*(\/\/|\*|\/\*)/.test(line) && ERRNO.test(line) ? [`${file}:${String(i + 1)}`] : []));
    expect(hits).toEqual([]);
  });
});
