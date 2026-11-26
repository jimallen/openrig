import type { BundleArchive } from "./bundle-archive.js";
import type { BundleFileReader, BundleFileWriter, BundleRouterFiles } from "./bundle-ports.js";
import type { PodBundleInstaller } from "./bundle-source-resolver.js";

/**
 * Everything the bundle context needs from the world, built once by the composition root (workspaces-egy6.1): the archive, the
 * reader and writer behind it, the content routers' file operations, and the installer. A caller that needs one of these takes it from
 * here; nothing in the domain builds its own.
 */
export interface BundleIo {
  readonly archive: BundleArchive;
  readonly reader: BundleFileReader;
  readonly writer: BundleFileWriter;
  readonly routerFiles: BundleRouterFiles;
  readonly installer: PodBundleInstaller;
}
