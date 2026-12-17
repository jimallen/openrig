import { BundleArchive } from "../domain/bundle/bundle-archive.js";
import type { BundleIo } from "../domain/bundle/bundle-io.js";
import type { HostEnvironment } from "../domain/host-environment.js";
import { PodBundleInstaller } from "../domain/bundle/bundle-source-resolver.js";
import { NodeBundleArchiveStore } from "./node-bundle-archive.js";
import { NodeBundleFileReader, NodeBundleFileWriter } from "./node-bundle-files.js";
import { createNodeBundleFsOps } from "./node-bundle-fs-ops.js";
import { createNodeBundleRouterFiles } from "./node-bundle-router-files.js";
import { systemClock } from "./system-clock.js";

/** The bundle context's I/O over node:fs and tar: the one place the node adapters are put together (startup.ts calls it once). */
export function createNodeBundleIo(host: Pick<HostEnvironment, "openrigHome" | "tempDir">): BundleIo {
  const reader = new NodeBundleFileReader();
  const writer = new NodeBundleFileWriter();
  const archive = new BundleArchive({ archive: new NodeBundleArchiveStore(), reader, writer, clock: systemClock });
  return {
    archive,
    reader,
    writer,
    routerFiles: createNodeBundleRouterFiles(),
    installer: new PodBundleInstaller({ host, reader, writer }),
    fsOps: createNodeBundleFsOps(),
    tempDir: () => host.tempDir(),
  };
}
