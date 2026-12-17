// workspaces-q0ygw.3.5 (EDG P3c, lane irreversible): positional census pinning the security and
// architectural boundaries of the daemon `guarded_exec` runtime.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { must } from "./helpers/must.js";

const DAEMON_SRC = path.resolve(import.meta.dirname, "../src");

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkTs(full));
    else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) out.push(full);
  }
  return out.sort();
}

function rel(file: string): string {
  return path.relative(DAEMON_SRC, file).split(path.sep).join("/");
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

describe("EDG P3c — guarded_exec runtime positional census (workspaces-q0ygw.3.5)", () => {
  const allSrc = walkTs(DAEMON_SRC);

  it("keeps domain/workflow/edg-workflow-executor.ts free of fs, child_process, process.env, and sqlite", () => {
    const text = stripComments(readFileSync(path.join(DAEMON_SRC, "domain/workflow/edg-workflow-executor.ts"), "utf8"));
    expect(text).not.toMatch(/from\s+["']node:fs["']/);
    expect(text).not.toMatch(/from\s+["']node:child_process["']/);
    expect(text).not.toMatch(/from\s+["']better-sqlite3["']/);
    expect(text).not.toMatch(/\bprocess\.env\b/);
    // Must re-verify provenance, policy, executable resolution, and cwd confinement BEFORE execute()
    const idxHash = text.indexOf("freshHash !== specRow.sourceHash");
    const idxProv = text.indexOf("provenanceReader.inspect(");
    const idxResolve = text.indexOf("executableResolver.resolve(");
    const idxPolicy = text.indexOf("evaluateGuardedExecPolicy(");
    const idxConfine = text.indexOf(".confine(");
    const idxExec = text.indexOf("processExecutor.execute(");
    expect(idxHash).toBeGreaterThan(-1);
    expect(idxProv).toBeGreaterThan(idxHash);
    expect(idxResolve).toBeGreaterThan(idxProv);
    expect(idxPolicy).toBeGreaterThan(idxResolve);
    expect(idxConfine).toBeGreaterThan(idxPolicy);
    expect(idxExec).toBeGreaterThan(idxConfine);
    // Must exec resolvedExe.resolvedPath, never raw ge.argv[0]
    expect(text).toContain("[resolvedExe.resolvedPath, ...ge.argv.slice(1)]");
  });

  it("pins NodeEdgProcessExecutor as the sole daemon guarded_exec process adapter with shell:false, detached:true, and O_NOFOLLOW 0o600", () => {
    const impls = allSrc.filter((f) => readFileSync(f, "utf8").includes("implements GuardedExecProcessExecutor")).map(rel);
    expect(impls).toEqual(["adapters/node-edg-process-executor.ts"]);

    const text = stripComments(readFileSync(path.join(DAEMON_SRC, "adapters/node-edg-process-executor.ts"), "utf8"));
    expect(text).toContain("shell: false");
    expect(text).toContain("detached: true");
    expect(text).toContain("constants.O_CREAT");
    expect(text).toContain("constants.O_EXCL");
    expect(text).toContain("constants.O_NOFOLLOW");
    expect(text).toContain("0o600");
    expect(text).not.toMatch(/\bprocess\.env\b/);
  });

  it("pins NodeEdgWorkingDirectory as the sole daemon WorkingDirectory adapter using osRealPath (never realpathSync)", () => {
    const impls = allSrc.filter((f) => readFileSync(f, "utf8").includes("implements WorkingDirectory")).map(rel);
    expect(impls).toEqual(["adapters/node-edg-working-directory.ts"]);

    const text = stripComments(readFileSync(path.join(DAEMON_SRC, "adapters/node-edg-working-directory.ts"), "utf8"));
    expect(text).toContain("osRealPath(");
    expect(text).not.toMatch(/\brealpathSync\b/);
    expect(text).toContain("0o700");
  });

  it("pins createDaemonInProgressWithinTransaction callers strictly to sqlite-workflow-composition.ts", () => {
    const callers = allSrc
      .filter((f) => rel(f) !== "domain/queue-repository.ts" && readFileSync(f, "utf8").includes("createDaemonInProgressWithinTransaction"))
      .map(rel);
    expect(callers).toEqual(["adapters/sqlite-workflow-composition.ts"]);
  });

  it("pins workflow-boot-sweep.ts to zero subprocess execution and exclusive recovery through projectStep", () => {
    const text = stripComments(readFileSync(path.join(DAEMON_SRC, "domain/workflow/workflow-boot-sweep.ts"), "utf8"));
    expect(text).not.toContain("processExecutor");
    expect(text).not.toContain("EdgWorkflowExecutor");
    expect(text).not.toMatch(/from\s+["']node:child_process["']/);
    expect(text).toContain("daemon_restarted_mid_guarded_exec");
    expect(text).toContain("deps.projectStep(");
  });

  it("pins single daemon EdgGraphStore wiring in startup.ts + shutdown hook in index.ts", () => {
    const startup = stripComments(readFileSync(path.join(DAEMON_SRC, "startup.ts"), "utf8"));
    const index = stripComments(readFileSync(path.join(DAEMON_SRC, "index.ts"), "utf8"));
    expect(startup).toContain("new SqliteEdgGraphStore(db)");
    expect(startup).toContain("new EdgWorkflowExecutor(");
    expect(index).toContain("edg-workflow-executor");
    expect(index).toContain("edgWorkflowExecutor?.stop()");
  });

  it("workspaces-q0ygw.7 + vqugr: the daemon's EdgWorkflowExecutor is built with the real composed seat guard (rig-body, then policies.edg.pre_tool_use_guard read as set), not a stand-in", () => {
    const startup = stripComments(readFileSync(path.join(DAEMON_SRC, "startup.ts"), "utf8"));
    const constructions = startup.split("new EdgWorkflowExecutor(").slice(1);
    expect(constructions).toHaveLength(1);
    const block = must(constructions[0]).slice(0, must(constructions[0]).indexOf("});"));
    expect(block).toMatch(/\bseatGuard:\s*edgSeatGuard\(\{ readSetting: \(\) => openSettingsStore\(\)\.resolveRawStrict\(EDG_PRE_TOOL_USE_GUARD_KEY\)\.raw \}\)/);
    expect(startup).toMatch(/import \{ EDG_PRE_TOOL_USE_GUARD_KEY, edgSeatGuard \} from "\.\/adapters\/pre-tool-use-seat-guard\.js";/);
  });
});
