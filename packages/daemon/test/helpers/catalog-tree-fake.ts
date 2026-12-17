// workspaces-je62: an in-memory file tree for the domain tests of the catalog reader. It answers the CatalogTreeReads questions from a
// description, touches no disk, and records every question asked.
import type { CatalogTreeReads, TreeDirent, TreeStat } from "../../src/domain/skill/skill-catalog-tree-reads.js";
import { must } from "./must.js";

export type FakeNode =
  | { kind: "file"; text: string; mode?: number }
  | { kind: "dir"; mode?: number }
  /** A symbolic link; `to` is the path it points at (it exists to pathExists only when that path does). */
  | { kind: "link"; to: string; /** The listing calls it a folder (a link swapped in after the listing was read). */ listedAsFolder?: boolean }
  /** Something that is neither: a socket, a device. */
  | { kind: "other" };

const enoent = (path: string): Error => Object.assign(new Error(`ENOENT: no such file or directory, '${path}'`), { code: "ENOENT" });

export function fakeTree(nodes: Record<string, FakeNode>, realpaths: Record<string, string> = {}): CatalogTreeReads & { asked: string[] } {
  const asked: string[] = [];
  const statOf = (node: FakeNode): TreeStat => ({
    isSymbolicLink: () => node.kind === "link",
    isDirectory: () => node.kind === "dir",
    isFile: () => node.kind === "file",
    mode: node.kind === "file" ? node.mode ?? 0o644 : node.kind === "dir" ? node.mode ?? 0o755 : 0o777,
  });
  const nodeAt = (path: string): FakeNode => {
    const node = nodes[path];
    if (node === undefined) throw enoent(path);
    return node;
  };
  const follow = (path: string): FakeNode | undefined => {
    let node = nodes[path];
    for (let hops = 0; node?.kind === "link" && hops < 8; hops++) node = nodes[node.to];
    return node?.kind === "link" ? undefined : node;
  };
  return {
    asked,
    realpath: (path) => { asked.push(`realpath ${path}`); return realpaths[path] ?? path; },
    hasEntry: (path) => { asked.push(`hasEntry ${path}`); return nodes[path] !== undefined; },
    pathExists: (path) => { asked.push(`pathExists ${path}`); return follow(path) !== undefined; },
    lstat: (path) => { asked.push(`lstat ${path}`); return statOf(nodeAt(path)); },
    // workspaces-ca02.1: the two looks in the rule's words; the fake has no name it cannot look at.
    kindOfEntry: (path) => {
      asked.push(`kindOfEntry ${path}`);
      const node = nodes[path];
      return node === undefined ? { kind: "absent" } : node.kind === "link" ? { kind: "link" } : node.kind === "dir" ? { kind: "directory" } : { kind: "other" };
    },
    kindFollowingLinks: (path) => {
      asked.push(`kindFollowingLinks ${path}`);
      const node = follow(realpaths[path] ?? path);
      return node === undefined ? { kind: "absent" } : node.kind === "dir" ? { kind: "directory" } : { kind: "other" };
    },
    readEntries: (path) => {
      asked.push(`readEntries ${path}`);
      if (nodeAt(path).kind !== "dir") throw Object.assign(new Error(`ENOTDIR: not a directory, scandir '${path}'`), { code: "ENOTDIR" });
      const prefix = path === "/" ? "/" : `${path}/`;
      return Object.keys(nodes)
        .filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes("/") && key !== path)
        .map((key): TreeDirent => ({ name: key.slice(prefix.length), isDirectory: () => { const n = must(nodes[key]); return n.kind === "dir" || (n.kind === "link" && n.listedAsFolder === true); } }));
    },
    readText: (path) => {
      asked.push(`readText ${path}`);
      const node = follow(path);
      if (node === undefined) throw enoent(path);
      if (node.kind !== "file") throw Object.assign(new Error(`EISDIR: illegal operation on a directory, read '${path}'`), { code: "EISDIR" });
      return node.text;
    },
    readBytes: (path) => { asked.push(`readBytes ${path}`); return new TextEncoder().encode(((): string => {
      const node = follow(path);
      if (node === undefined) throw enoent(path);
      if (node.kind !== "file") throw Object.assign(new Error(`EISDIR: illegal operation on a directory, read '${path}'`), { code: "EISDIR" });
      return node.text;
    })()); },
  };
}
