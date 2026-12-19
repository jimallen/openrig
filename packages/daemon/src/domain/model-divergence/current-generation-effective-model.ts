import { resolveIdentityVerifiedClaudeRecord, resolveIdentityVerifiedCodexRecord, type ClaudeOccupantRecordInput, type CurrentGenerationDeps } from "./current-generation-record.js";
import { readClaudeEffectiveModel, readCodexEffectiveModel, type EffectiveModelFileReader } from "./effective-model-readers.js";
import type { EffectiveModelRead, PinnedSeat } from "./model-divergence-monitor.js";

/** Read the model only from the current occupant's verified provider record. */
export async function readCurrentGenerationEffectiveModel(
  seat: PinnedSeat,
  cycle: { listProcesses: CurrentGenerationDeps["listProcesses"] } | undefined,
  ports: {
    process: CurrentGenerationDeps;
    bootAtOf: (nodeId: PinnedSeat["nodeId"]) => string | null;
    generationOf: (nodeId: PinnedSeat["nodeId"]) => string | null;
    bindingOf: (nodeId: PinnedSeat["nodeId"]) => ClaudeOccupantRecordInput["binding"];
    paneOf: (nodeId: PinnedSeat["nodeId"]) => string | null;
    identityOf: (nodeId: PinnedSeat["nodeId"]) => ClaudeOccupantRecordInput["identity"];
    sidecarOf: (sessionName: PinnedSeat["sessionName"]) => ClaudeOccupantRecordInput["sidecar"];
    codexPath: Parameters<typeof resolveIdentityVerifiedCodexRecord>[3];
    readCodexHeader: Parameters<typeof resolveIdentityVerifiedCodexRecord>[4];
    fileExists: (path: string) => boolean;
    files: EffectiveModelFileReader;
  },
): Promise<EffectiveModelRead> {
  // The poll-scoped census takes precedence so a cycle makes only one process-table read.
  const process = cycle ? { ...ports.process, listProcesses: cycle.listProcesses } : ports.process;
  if (seat.runtime === "codex") {
    const occupant = {
      sessionName: seat.sessionName, generation: seat.generation,
      occupantBootAt: ports.bootAtOf(seat.nodeId),
      binding: ports.bindingOf(seat.nodeId), identity: ports.identityOf(seat.nodeId),
    };
    const record = await resolveIdentityVerifiedCodexRecord(occupant, process, {
      generation: () => ports.generationOf(seat.nodeId),
      pane: () => ports.paneOf(seat.nodeId),
    }, ports.codexPath, ports.readCodexHeader);
    if (!record.ok) return { ok: false, reason: record.reason };
    const model = readCodexEffectiveModel(record.path, ports.files);
    return model ? { ok: true, model } : { ok: false, reason: `no model signal in the bounded read of ${record.path}` };
  }
  if (seat.runtime === "claude-code") {
    const occupantBootAt = ports.bootAtOf(seat.nodeId);
    const sidecar = ports.sidecarOf(seat.sessionName);
    const selection = await resolveIdentityVerifiedClaudeRecord({
      sessionName: seat.sessionName, generation: seat.generation, occupantBootAt,
      binding: ports.bindingOf(seat.nodeId), identity: ports.identityOf(seat.nodeId), sidecar,
    }, process, ports.fileExists);
    if (!selection.ok) return { ok: false, reason: selection.reason };
    const model = readClaudeEffectiveModel(selection.path, ports.files);
    return model
      ? { ok: true, model }
      : { ok: false, reason: `no assistant turn yet in the current occupant record ${selection.path} (selected from ${selection.source})` };
  }
  return { ok: false, reason: `runtime ${seat.runtime ?? "unknown"} has no effective-model reader yet` };
}
