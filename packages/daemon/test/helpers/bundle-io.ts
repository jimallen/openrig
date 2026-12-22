import { createNodeBundleIo } from "../../src/adapters/node-bundle-io.js";
import { createNodeHostEnvironment } from "../../src/adapters/node-host-environment.js";
import type { BundleIo } from "../../src/domain/bundle/bundle-io.js";

// workspaces-egy6.1: the bundle context's file and archive I/O over node:fs and tar, built the way startup.ts builds it, for tests that
// drive the real adapters. The thin functions keep the call sites of the free functions the domain exported before the ports.
export const bundleIo: BundleIo = createNodeBundleIo(createNodeHostEnvironment(() => "tmux"));
/** What a resolver is constructed with besides its host. */
export const resolverIo: Pick<BundleIo, "archive" | "reader" | "writer"> = { archive: bundleIo.archive, reader: bundleIo.reader, writer: bundleIo.writer };

export const pack = (stagingDir: string, outputPath: string): Promise<string> => bundleIo.archive.pack(stagingDir, outputPath);
export const unpack = (archivePath: string, outputDir: string): Promise<void> => bundleIo.archive.unpack(archivePath, outputDir);
export const verifyArchiveDigest = (archivePath: string): { valid: boolean; expected: string; actual: string } => bundleIo.archive.verifyDigest(archivePath);
export const collectUnsafeArchiveEntries = (archivePath: string): Promise<string[]> => bundleIo.archive.collectUnsafeEntries(archivePath);
export const materializePodBundle = (extractedDir: string, targetRoot: string, preserveConflicts = false): ReturnType<typeof bundleIo.installer.materialize> =>
  bundleIo.installer.materialize(extractedDir, targetRoot, preserveConflicts);
