// workspaces-egy6.1 S3: the real node adapters for the watchdog engine's file-reading built-in policies, for the tests that exercise them.
import { createNodeArtifactPoolSource, createNodeWatchedFileMeter } from "../../src/adapters/node-policy-sources.js";
import type { WatchdogPolicySources } from "../../src/domain/watchdog-policy-engine.js";

export const nodePolicySources: WatchdogPolicySources = { artifactPools: createNodeArtifactPoolSource(), watchedFileMeter: createNodeWatchedFileMeter() };
