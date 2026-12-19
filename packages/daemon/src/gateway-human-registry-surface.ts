// The NARROW `@openrig/daemon/gateway-human-registry` public surface (packaging ruling A,
// same rail as ./crash-cart): the human-fragment schema + registry projection + the
// verb-add writer. The registry is home-state (fragments under getOpenRigHome()), so the
// daemon is its canonical home; the CLI `rig gateway human add` verb lazy-imports THIS
// surface (dep rail 2) instead of carrying a second copy — ONE source, no twin-parity pin.
export * from "./domain/gateway/human-registry.js";
export { channelStateDigest } from "./domain/gateway/channel-operations.js";
import { runChannelOperation as coreRunChannelOperation } from "./domain/gateway/channel-operations.js";
import { nodeChannelOperationsLedger } from "./adapters/node-channel-operations-files.js";
import { systemClock } from "./adapters/system-clock.js";
export const runChannelOperation = <T>(
  input: Parameters<typeof coreRunChannelOperation<T>>[0],
  home: string,
): ReturnType<typeof coreRunChannelOperation<T>> => coreRunChannelOperation(input, home, nodeChannelOperationsLedger, systemClock);

// CLI composition: keep the public commands on the same registry implementation.
import * as core from "./domain/gateway/human-registry.js";
import { nodeHumanRegistryFiles } from "./adapters/node-human-registry-files.js";
import { nodeDispatchBufferFiles } from "./adapters/node-dispatch-buffer-files.js";
export const projectHumans = (home: string): core.ProjectResult => core.projectHumans(home, nodeHumanRegistryFiles);
export const writeProjection = (home: string): ReturnType<typeof core.writeProjection> => core.writeProjection(home, nodeHumanRegistryFiles);
export const addHumanFragment = (raw: unknown, home: string, opts: { replace?: boolean } = {}): core.AddHumanResult => core.addHumanFragment(raw, home, nodeHumanRegistryFiles, opts);
export const registerSingleHuman = <T>(id: string, home: string, register: () => Promise<T>): ReturnType<typeof core.registerSingleHuman<T>> => core.registerSingleHuman(id, home, nodeHumanRegistryFiles, register);
export const listHumans = (home: string): core.ListHumansResult => core.listHumans(home, nodeHumanRegistryFiles);
export const showHuman = (id: string, home: string): core.ShowHumanResult => core.showHuman(id, home, nodeHumanRegistryFiles);
export const setHumanField = (id: string, field: string, value: string, home: string): core.SetHumanFieldResult => core.setHumanField(id, field, value, home, nodeHumanRegistryFiles);
export const removeHumanFragment = (id: string, opts: { force?: boolean; inflight: core.InflightItem[] }, home: string): core.RemoveHumanResult => core.removeHumanFragment(id, opts, home, nodeHumanRegistryFiles, systemClock);
export const pendingConversationsFor = (id: string, home: string): core.InflightItem[] => core.pendingConversationsFor(id, home, nodeDispatchBufferFiles);
export const loadHumanRegistry = (home: string, opts: { readOnly?: boolean } = {}): core.LoadResult => core.loadHumanRegistry(home, nodeHumanRegistryFiles, opts);
