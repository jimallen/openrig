import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..", "src");
const watched = new Set(["launchHarness", "respawnPane", "sendResumeCommand", "createSuccessor", "createSession"]);
function calls(source: string, file: string): string[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && watched.has(node.expression.name.text)) found.push(node.expression.name.text);
    ts.forEachChild(node, visit);
  }
  visit(parsed); return found;
}
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(join(dir, entry.name)) : entry.name.endsWith(".ts") ? [join(dir, entry.name)] : []);
}
const expected: Record<string, string[]> = {
  "domain/node-launcher.ts": ["createSession"],
  "domain/resume-metadata-refresher.ts": ["createSession"], // private probe, never a seat
  "domain/seat-handover-service.ts": ["createSuccessor"],
  "domain/seat-restart-in-place.ts": ["respawnPane", "respawnPane", "sendResumeCommand"],
  "domain/startup-orchestrator.ts": ["launchHarness"],
  "domain/successor-session-launcher.ts": ["launchHarness", "respawnPane"],
};
function classified(source: string, required: readonly string[]): boolean {
  const parsed = ts.createSourceFile("site.ts", source, ts.ScriptTarget.Latest, true);
  const names: Set<string> = new Set();
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) names.add(node.expression.name.text);
    ts.forEachChild(node, visit);
  }
  visit(parsed); return required.every(name => names.has(name));
}

describe("persona launch writer census", () => {
  it("classifies every harness, resume, respawn and shell creation call", () => {
    const found = Object.fromEntries(files(join(root, "domain")).map(path => [relative(root, path), calls(readFileSync(path, "utf8"), path).sort()] as const).filter(([, names]) => names.length));
    expect(Object.keys(found).length).toBeGreaterThan(0);
    expect(found).toEqual(expected);
    const extra = calls("future.launchHarness(binding)", "future.ts");
    expect(extra).toEqual(["launchHarness"]);
    expect({ ...found, "domain/future.ts": extra }).not.toEqual(expected); // new-call control
  });
  it("keeps the launch writer and pre-cutover marker on their classified paths", () => {
    const node = readFileSync(join(root, "domain/node-launcher.ts"), "utf8");
    const nodeCommit = readFileSync(join(root, "adapters/sqlite-node-launcher-storage.ts"), "utf8");
    const nodeComposition = readFileSync(join(root, "adapters/sqlite-lifecycle-a-composition.ts"), "utf8");
    const startup = readFileSync(join(root, "domain/startup-orchestrator.ts"), "utf8");
    const handover = readFileSync(join(root, "domain/seat-handover-service.ts"), "utf8");
    const handoverCommit = readFileSync(join(root, "adapters/sqlite-seat-handover-transitions.ts"), "utf8");
    const successor = readFileSync(join(root, "domain/successor-session-launcher.ts"), "utf8");
    const restart = readFileSync(join(root, "domain/seat-restart-in-place.ts"), "utf8");
    const paneRebind = readFileSync(join(root, "domain/seat-attention-reconciler.ts"), "utf8");
    const restore = readFileSync(join(root, "domain/restore-orchestrator.ts"), "utf8");
    const restoreComposition = readFileSync(join(root, "adapters/sqlite-restore-composition.ts"), "utf8");
    const daemonStartup = readFileSync(join(root, "startup.ts"), "utf8");
    expect(classified(node, ["commitNodeLaunch"])).toBe(true);
    expect(classified(nodeCommit, ["beginOccupant"])).toBe(true);
    expect(classified(nodeCommit.replaceAll(".beginOccupant(", ".bypassed("), ["beginOccupant"])).toBe(false); // writer-bypass control
    expect(nodeComposition).toContain("personaLaunchWriter,");
    expect(classified(startup, ["nonceForSession", "recordDelivered"])).toBe(true);
    expect(handover).toContain('type: "seat.handover_started"');
    expect(classified(handoverCommit, ["beginOccupant"])).toBe(true);
    expect(successor).toContain("input.beforeReplacement()");
    expect(restart).toContain('"seat.restart_in_place_started"'); // the old record stays unknown through a restart
    expect(restart).toContain("personaLaunch:");
    expect(classified(paneRebind, ["bindOccupant"])).toBe(true);
    expect(restore).toContain("this.startupLaunch.start(");
    expect(restoreComposition).toContain("personaLaunchWriter: deps.personaLaunchWriter");
    expect(restoreComposition).toContain("personaDeliveryEvidence: deps.personaDeliveryEvidence");
    expect(daemonStartup).toMatch(/composeRestoreOrchestrator\(\{[^}]*personaLaunchWriter, personaDeliveryEvidence/s);
  });
});
