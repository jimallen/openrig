import fs from "node:fs";
import nodePath from "node:path";
import type { BundleFileReader, BundleFileWriter, DirectoryIdentity, DirectoryListing, FileWithoutFollowing, PathKind } from "../domain/bundle/bundle-ports.js";

// The node:fs adapter of the bundle context's BundleFileReader and BundleFileWriter (workspaces-egy6.1). One implementation under two
// ports: a caller given only the reader cannot write.

function kindOf(stat: fs.Stats): PathKind {
  if (stat.isSymbolicLink()) return "link";
  if (stat.isFile()) return "file";
  if (stat.isDirectory()) return "directory";
  return "other";
}

function isAbsent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

export class NodeBundleFileReader implements BundleFileReader {
  kind(path: string, options?: { followLinks: boolean }): PathKind {
    try {
      return kindOf(options?.followLinks ? fs.statSync(path) : fs.lstatSync(path));
    } catch (error) {
      // fs.statSync(path, { throwIfNoEntry: false }) answers undefined for both codes; so does this.
      if (isAbsent(error) || (error as NodeJS.ErrnoException | null)?.code === "ENOTDIR") return "absent";
      throw error;
    }
  }

  exists(path: string): boolean {
    return fs.existsSync(path);
  }

  readText(path: string): string {
    return fs.readFileSync(path, "utf-8");
  }

  readBytes(path: string): Uint8Array {
    return fs.readFileSync(path);
  }

  listFiles(root: string): readonly string[] {
    const results: string[] = [];
    const walk = (directory: string, prefix: string): void => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(nodePath.join(directory, entry.name), relative);
        else results.push(relative);
      }
    };
    walk(root, "");
    return results;
  }

  listDirectory(path: string): readonly DirectoryListing[] {
    return fs.readdirSync(path, { withFileTypes: true }).map((entry): DirectoryListing => ({
      name: entry.name,
      kind: entry.isSymbolicLink() ? "link" : entry.isFile() ? "file" : entry.isDirectory() ? "directory" : "other",
    }));
  }

  realPath(path: string): string {
    return fs.realpathSync(path);
  }

  nativeRealPath(path: string): string {
    return fs.realpathSync.native(path);
  }

  readFileWithoutFollowing(path: string, maxBytes: number): FileWithoutFollowing {
    let fd: number | undefined;
    try {
      fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return { kind: "refused", reason: "not-a-file" };
      if (stat.size > maxBytes) return { kind: "refused", reason: "too-large" };
      return { kind: "read", bytes: fs.readFileSync(fd), size: stat.size };
    } catch (error) {
      // O_NOFOLLOW makes opening a link fail with ELOOP.
      if ((error as NodeJS.ErrnoException | null)?.code === "ELOOP") return { kind: "refused", reason: "link" };
      return { kind: "refused", reason: "unreadable" };
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  identityOf(path: string): DirectoryIdentity {
    let stat: fs.BigIntStats;
    try {
      stat = fs.lstatSync(path, { bigint: true });
    } catch (error) {
      if (isAbsent(error)) return { kind: "absent" };
      throw error;
    }
    if (!stat.isDirectory()) return { kind: "not-a-directory" };
    return { kind: "directory", id: `${String(stat.dev)}:${String(stat.ino)}` };
  }
}

export class NodeBundleFileWriter implements BundleFileWriter {
  ensureDirectory(path: string): void {
    fs.mkdirSync(path, { recursive: true });
  }

  writeFile(path: string, content: string | Uint8Array, options?: { mode?: number }): void {
    if (typeof content === "string") fs.writeFileSync(path, content, "utf-8");
    else fs.writeFileSync(path, content);
    if (options?.mode !== undefined) fs.chmodSync(path, options.mode);
  }

  copyFile(from: string, to: string): void {
    fs.copyFileSync(from, to);
  }

  copyForBackup(from: string, to: string): void {
    fs.cpSync(from, to, { recursive: true, dereference: false, verbatimSymlinks: true, preserveTimestamps: true, errorOnExist: true, force: false });
  }

  removeTree(path: string, options?: { failIfAbsent?: boolean }): void {
    fs.rmSync(path, { recursive: true, force: !options?.failIfAbsent });
  }

  makeUniqueDirectory(parent: string, prefix: string): string {
    return fs.mkdtempSync(nodePath.join(parent, prefix));
  }
}
