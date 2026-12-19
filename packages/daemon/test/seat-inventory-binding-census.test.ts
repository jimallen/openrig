import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import ts from "typescript";

const file = "src/domain/seat/seat-inventory-facts.ts";
// SeatHistoryEvent, SeatRestoreEvent, SeatStartupContext, SeatInventoryEdge and SeatSavedRecord are pre-existing separate read shapes owned by workspaces-0kpl.
const inventoryNames = [
  "nodeId", "rigId", "rigName", "logicalId", "podId", "podNamespace", "role", "runtime", "model", "codexConfigProfile",
  "agentRef", "profile", "cwd", "restorePolicy", "resolvedSpecName", "resolvedSpecVersion", "resolvedSpecHash",
  "occupantLifecycle", "continuityOutcome", "handoverResult", "previousOccupant", "handoverAt", "sessionId", "sessionName",
  "sessionCreatedAt", "sessionStatus", "intentionallyStopped", "startupStatus", "resumeType", "resumeToken", "sessionCodeMode",
  "nodeCodeMode", "nodeRemoteControl", "nodeClaudeConfigDir",
  "sessionClaudeConfigDir", "startupCompletedAt", "bindingAttachmentType", "bindingId", "bindingTmuxPane", "bindingTerminalAddress",
];
const portNames = [
  "restoreSpecVersion", "restoreRig", "restoreSeatIdentity",
  "inSnapshot", "activitySamplingSeats", "seatRows", "usableSnapshot", "usableSnapshots", "workspaceJson", "workspaceJsonOfAllRigs",
  "restoreEvents", "restartResults", "orientedSeats", "latestStartupFailure", "latestHeldEvent", "restoreReceiptsAfter", "latestSessionCodeMode",
  "latestSessionClaudeConfigDir", "nodeIdOf", "seatOfNode", "nodeIdsOfRig", "binding", "startupContext", "seatRecordColumns", "recentEvents", "edgesOf",
  "assignedWorkBySession", "identityOfNode", "identityOfRig", "identityOfAllRigs",
];

const activityNames = ["nodeId", "sessionName", "runtime", "attachmentType"];

interface PortCensus { inventory: string[]; activity: string[]; port: string[]; columnFields: string[] }
function census(source: string): PortCensus {
  const sf = ts.createSourceFile("seat-inventory-facts.ts", source, ts.ScriptTarget.Latest, true);
  const inventory = sf.statements.find((n): n is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(n) && n.name.text === "SeatInventoryFact");
  const port = sf.statements.find((n): n is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(n) && n.name.text === "SeatInventoryFacts");
  const activity = sf.statements.find((n): n is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(n) && n.name.text === "ActivitySamplingSeat");
  const names = (node: ts.InterfaceDeclaration | undefined): string[] => node?.members.map((member) => member.name?.getText(sf) ?? "<unnamed>") ?? [];
  const columnFields: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertySignature(node) || ts.isMethodSignature(node)) {
      const name = node.name.getText(sf).replace(/^['"]|['"]$/g, "");
      if (/^[a-z][a-z0-9]*_[a-z0-9_]+$/.test(name)) columnFields.push(name);
    }
    ts.forEachChild(node, visit);
  };
  if (port) visit(port);
  return { inventory: names(inventory), activity: names(activity), port: names(port), columnFields };
}
function rowLeak(source: string): boolean {
  if (/\bBindingRow\b/.test(source)) return true;
  if (!source.includes("interface SeatInventoryFacts")) return false;
  const result = census(source);
  return JSON.stringify(result.inventory) !== JSON.stringify(inventoryNames)
    || JSON.stringify(result.activity) !== JSON.stringify(activityNames)
    || JSON.stringify(result.port) !== JSON.stringify(portNames) || result.columnFields.length !== 0;
}

describe("seat inventory binding port census", () => {
  it("detects a database binding row and accepts a seat binding value", () => {
    expect(rowLeak("binding(node: NodeId): BindingRow | null;")).toBe(true);
    expect(rowLeak("binding(node: NodeId): Binding | null;")).toBe(false);
  });
  it("refuses an inline database-shaped binding accessor", () => {
    const source = readFileSync(file, "utf8").replace("  binding(node: NodeId): Binding | null;", "  binding(node: NodeId): Binding | null;\n  bindingRow?(node: NodeId): { node_id: NodeId };");
    expect(rowLeak(source)).toBe(true);
  });
  it("refuses a new accessor returning a legacy named row type", () => {
    const source = readFileSync(file, "utf8").replace("  binding(node: NodeId): Binding | null;", "  binding(node: NodeId): Binding | null;\n  bindingRow?(node: NodeId): SeatHistoryEvent;");
    expect(rowLeak(source)).toBe(true);
  });
  it("refuses an added SeatInventoryFact column", () => {
    const source = readFileSync(file, "utf8").replace("export interface SeatInventoryFact {", "export interface SeatInventoryFact {\n  extra_column: string;");
    expect(rowLeak(source)).toBe(true);
  });
  it("refuses an added activity sampling field", () => {
    const source = readFileSync(file, "utf8").replace("export interface ActivitySamplingSeat {", "export interface ActivitySamplingSeat {\n  extra_column: string;");
    expect(rowLeak(source)).toBe(true);
  });
  it("exports a binding value, without the persistence row or migration detail", () => {
    const source = readFileSync(file, "utf8");
    const result = census(source);
    console.log(`seat inventory port census: ${String(result.port.length)} port members, ${String(result.inventory.length)} SeatInventoryFact members; column-field hits:`, result.columnFields);
    expect(result.port).toEqual(portNames);
    expect(result.inventory).toEqual(inventoryNames);
    expect(result.activity).toEqual(activityNames);
    expect(result.columnFields).toEqual([]);
    expect(rowLeak(source)).toBe(false);
    expect(source).toContain("binding(node: NodeId): Binding | null;");
    expect(source).not.toContain("migration 121");
  });
});
