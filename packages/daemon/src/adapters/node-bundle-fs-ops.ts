import fs from "node:fs";
import nodePath from "node:path";
import type { AssemblerFsOps } from "../domain/bundle/bundle-assembler.js";
import type { BundleAuditFsOps } from "../domain/bundle/bundle-audit.js";
import type { IntegrityFsOps } from "../domain/bundle/bundle-integrity.js";
import type { BundleFsOps } from "../domain/bundle/bundle-io.js";
import type { FsOps } from "../domain/bundle/package-resolver.js";
import type { PodAssemblerFsOps } from "../domain/pod-bundle-assembler.js";
import { vendoredFileModeOf, vendoredRealPathOf, vendoredUnavailableReasonOf } from "./node-vendored-read-answers.js";
import type { PathJudgeIo } from "../domain/provider/codex/codex-mcp-servers.js";
import { VendoredFileRefused } from "../domain/vendored-file-guard.js";
import { deployedAgentsReleaseRoot } from "./agents-release-root.js";
import { checkCultureFile, checkVendoredFile, guardedAgentRefFsOps, productionVendoredReadDeps } from "./node-guarded-file-reader.js";

function walkDirectoryFiles(dir: string): string[] {
  const results: string[] = [];
  const walk = (d: string, prefix: string): void => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(nodePath.join(d, entry.name), relative);
      else results.push(relative);
    }
  };
  walk(dir, "");
  return results;
}

export function createNodePackageResolverFsOps(): FsOps {
  return {
    readFile: (p) => fs.readFileSync(p, "utf-8"),
    exists: (p) => fs.existsSync(p),
    listFiles: walkDirectoryFiles,
  };
}

export function createNodeAssemblerFsOps(): AssemblerFsOps {
  return {
    readFile: (p) => fs.readFileSync(p, "utf-8"),
    exists: (p) => fs.existsSync(p),
    mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
    writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
    copyDir: (s, d) => { fs.cpSync(s, d, { recursive: true }); },
  };
}

export function createNodeIntegrityFsOps(): IntegrityFsOps {
  return {
    readFile: (p) => fs.readFileSync(p, "utf-8"),
    // The staged tree holds only regular files. A legacy package copy keeps a symlink verbatim, and a read that
    // follows one to a FIFO would stall the daemon; refuse anything that is not a regular file before reading.
    readFileBuffer: (p) => {
      if (!fs.lstatSync(p).isFile()) {
        throw new VendoredFileRefused(`bundled file "${nodePath.basename(p)}" is not a regular file (a symlink, pipe or device in the staged bundle); copy the real file into the package`);
      }
      return fs.readFileSync(p);
    },
    writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
    exists: (p) => fs.existsSync(p),
    walkFiles: walkDirectoryFiles,
  };
}

export function createNodePodAssemblerFsOps(pathJudgeIo: PathJudgeIo | undefined): PodAssemblerFsOps {
  return {
    ...createNodeAssemblerFsOps(),
    ...guardedAgentRefFsOps,
    agentsReleaseRoot: deployedAgentsReleaseRoot(),
    ...(pathJudgeIo ? { pathJudgeIo } : {}),
    realpath: (p) => fs.realpathSync(p),
    readFile: (p) => fs.readFileSync(p, "utf-8"),
    readFileBuffer: (p) => fs.readFileSync(p),
    readCultureFile: (requested, resolved) => checkCultureFile(requested, resolved),
    readVendoredFile: (requested, resolved) => checkVendoredFile(requested, resolved),
    resolveVendoredPath: (p) => vendoredRealPathOf(() => fs.realpathSync(p)),
    fileMode: (p) => vendoredFileModeOf(() => fs.statSync(p).mode & 0o777),
    writeFile: (p, c, mode) => {
      fs.writeFileSync(p, c);
      if (mode !== undefined) fs.chmodSync(p, mode);
    },
    exists: (p) => fs.existsSync(p),
    listFiles: (dir, onUnreadable) => {
      const files: string[] = [];
      const walk = (directory: string, prefix: string): void => {
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(directory, { withFileTypes: true });
        } catch (error) {
          if (onUnreadable?.(directory, vendoredUnavailableReasonOf(error))) return;
          throw error;
        }
        for (const entry of entries) {
          const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (entry.isDirectory()) walk(nodePath.join(directory, entry.name), relative);
          else files.push(relative);
        }
      };
      walk(dir, "");
      return files;
    },
  };
}

/** Real BundleAuditFsOps backed by node:fs. */
export function createNodeBundleAuditFsOps(): BundleAuditFsOps {
  return {
    appendFile: (p, c) => { fs.appendFileSync(p, c, "utf-8"); },
    readFile: (p) => fs.readFileSync(p, "utf-8"),
    exists: (p) => fs.existsSync(p),
    mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
  };
}

/** Composition-root factory for all bundle route FsOps backed by node:fs (workspaces-pocg.32.2). */
export function createNodeBundleFsOps(): BundleFsOps {
  return {
    packageResolver: createNodePackageResolverFsOps(),
    assembler: createNodeAssemblerFsOps(),
    integrity: createNodeIntegrityFsOps(),
    audit: createNodeBundleAuditFsOps(),
    vendoredReadDeps: productionVendoredReadDeps,
    podAssembler: createNodePodAssemblerFsOps,
  };
}
