import type { DaemonClient } from "../../src/client.js";
import { runRemoteHttpOp, runRemoteHttpOp as remoteAlias } from "../../src/remote-host-ops.js";
import * as remote from "../../src/remote-host-ops.js";

export function observe(client: DaemonClient): unknown[] {
  return [client.get.bind(client), client.post.bind(client), client["getText"].bind(client), client.homeFetch.bind(client), runRemoteHttpOp];
}

export function observeNamespace(): unknown {
  return remote.runRemoteHttpOp;
}

export function observeAlias(): unknown {
  return remoteAlias;
}

export async function observeDynamic(): Promise<unknown> {
  const { runRemoteHttpOp: dynamicallyImported } = await import("../../src/remote-host-ops.js");
  return dynamicallyImported;
}

export function wrappedCalls(client: DaemonClient): unknown[] {
  return [(client.get)<unknown>("/parenthesized"), (client.post as (path: string) => unknown)("/cast"), (client.getText as typeof client.getText | undefined)!("/nonnull")];
}
