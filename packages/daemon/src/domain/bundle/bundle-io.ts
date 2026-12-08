import type { PathJudgeIo } from "../provider/codex/codex-mcp-servers.js";
import type { PodAssemblerFsOps } from "../pod-bundle-assembler.js";
import type { VendoredTreeDeps } from "../vendored-file-guard.js";
import type { BundleArchive } from "./bundle-archive.js";
import type { AssemblerFsOps } from "./bundle-assembler.js";
import type { BundleAuditFsOps } from "./bundle-audit.js";
import type { IntegrityFsOps } from "./bundle-integrity.js";
import type { BundleFileReader, BundleFileWriter, BundleRouterFiles } from "./bundle-ports.js";
import type { PodBundleInstaller } from "./bundle-source-resolver.js";
import type { FsOps } from "./package-resolver.js";

/**
 * Composition-supplied filesystem operations for bundle creation, integrity,
 * vendoring, and install-audit persistence (workspaces-pocg.32.2). Built in
 * `adapters/node-bundle-fs-ops.ts`, never inside HTTP routes.
 */
export interface BundleFsOps {
  readonly packageResolver: FsOps;
  readonly assembler: AssemblerFsOps;
  readonly integrity: IntegrityFsOps;
  readonly audit: BundleAuditFsOps;
  readonly vendoredReadDeps: VendoredTreeDeps;
  podAssembler(pathJudgeIo: PathJudgeIo | undefined): PodAssemblerFsOps;
}

/**
 * Everything the bundle context needs from the world, built once by the composition root (workspaces-egy6.1): the archive, the
 * reader and writer behind it, the content routers' file operations, the installer, the bundle route FsOps, and the host temp dir.
 * A caller that needs one of these takes it from here; nothing in the domain or route builds its own.
 */
export interface BundleIo {
  readonly archive: BundleArchive;
  readonly reader: BundleFileReader;
  readonly writer: BundleFileWriter;
  readonly routerFiles: BundleRouterFiles;
  readonly installer: PodBundleInstaller;
  readonly fsOps: BundleFsOps;
  readonly tempDir: () => string;
}
