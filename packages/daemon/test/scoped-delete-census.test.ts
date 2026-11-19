// workspaces-42t: a recursive delete of a computed path deletes only what its caller made. On 2026-11-19 a test mutant turned a
// teardown into a recursive delete of /tmp. This census reads every product source (packages/*/src) with the TypeScript parser
// (helpers/scoped-delete-census.ts): each recursive delete (an fs rm/rmdir whose options set `recursive`, rimraf, trash, a spawn of
// `rm -r`/`rm -f` or `gio trash`) is either PROVABLE, its target only ever a directory the same code made with mkdtemp (or a literal
// path inside one), or listed below by its file, its enclosing function and its target text, with the reason it deletes only what
// its caller made. The list must match the tree exactly, by count, so an entry cannot go stale and a new unprovable delete is a
// decision, not a silent pass. A temporary directory that crosses a function boundary goes through adapters/owned-temp.ts
// (makeOwnedTemp, removeOwnedTemp), which refuses at run time any path this process did not make.
//
// Non-recursive forced deletes (`rmSync(p, { force: true })`, a literal `rm -f file`) cannot take a tree: without `recursive` they
// remove one file or an empty directory and fail on anything else. They are pinned by file below, so a new one is a decision too.
// The classifier fails closed (verify-sec F1, F2): a target written any way it does not fully read, options with a spread or a
// computed key, and an rm or delete command it cannot read all count as unprovable recursive deletes.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { scanDeletes } from "./helpers/scoped-delete-census.js";

const PACKAGES = fileURLToPath(new URL("../../", import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return ["node_modules", "dist"].includes(e.name) ? [] : sources(full);
    return /\.(ts|tsx|mts|cts)$/.test(e.name) && !e.name.endsWith(".d.ts") ? [full] : [];
  });
}

const JIM_WORKSPACE = "Jim, 2026-11-19: workspace items are deletable by rm/delete/prune; targets are always <root>/<name> from a symlink-skipping scan";

/** Recursive deletes the parser cannot prove, by `<file>|<enclosing function>|<target>`: how many, and why each deletes only its own. */
const LISTED: Record<string, { count: number; why: string }> = {
  "cli/src/commands/destroy.ts|removePath|targetPath": { count: 1, why: "rig destroy's targets (state root, transcripts) come from configuration; executeDestroy refuses, before anything else, a target that is the filesystem root, the home directory or an ancestor of it (unsafeDestroyTarget)" },
  "cli/src/commands/scope.ts|action(callback)|sliceAbs": { count: 1, why: "the slice folder is claimed by an exclusive mkdirSync (EEXIST if another creator made it) and rolled back only when createdSlice" },
  "daemon/src/adapters/hook-seen-store.ts|HookSeenStore.discardSpool|this.spoolDir(seat)": { count: 1, why: "the store's own spool: <root>/<seatGateFolder(seat)>/spool, where seatGateFolder percent-encodes every '/' and '.'" },
  "daemon/src/adapters/hook-seen-store.ts|HookSeenStore.discardSpool|this.resentDir(seat)": { count: 1, why: "the store's own resend counts: <root>/<seatGateFolder(seat)>/resent" },
  "daemon/src/adapters/owned-temp.ts|remove|p": { count: 1, why: "removeOwnedTemp's remover: called only after the path is checked to be a directory makeOwnedTemp made, or inside one" },
  "daemon/src/adapters/plugin-vendor-fs.ts|removeTree|p": { count: 1, why: "the vendor swap's remover (plugin-vendor-service.ts): its staged tree (an exclusive makeDir), the old copy it renamed aside, and leftovers named .<plugin>.openrig-(staging|old)-* that only the swap creates" },
  "daemon/src/domain/agent-images/agent-image-library-service.ts|AgentImageLibraryService.install|targetDir": { count: 1, why: "the image directory is created by an exclusive mkdirSync in this call and removed only when that install did not finish" },
  "daemon/src/domain/bundle-source-resolver.ts|removeTree|p": { count: 1, why: "the resolvers' remover: cleanup calls it only after refuseUnlessMade proves the path is an extraction directory that resolver made with mkdtemp, still the same directory (device and inode)" },
  "daemon/src/domain/bundle-source-resolver.ts|materializePodBundle|nodePath.join(targetRoot, rel)": { count: 1, why: "an explicitly requested stopped-team replacement: each rel comes from walking the extracted bundle (directory entries, no '..'), and every original is copied to a fresh mkdtemp backup before any is removed" },
  "daemon/src/domain/context-packs/context-pack-library-service.ts|ContextPackLibraryService.composeFromFiles|targetDir": { count: 2, why: "the pack directory is created by an exclusive mkdirSync in this call (createdTarget) and removed only when that compose failed or did not index as itself" },
  "daemon/src/domain/context-packs/context-pack-library-service.ts|ContextPackLibraryService.removeByRef|removedPath": { count: 1, why: JIM_WORKSPACE },
  "daemon/src/domain/skill-catalog.ts|reconcileSkillLoadout|action.target": { count: 1, why: "rollback of this apply: each action.target was written by this call (its original moved to the mkdtemp staging root first) and is restored from that backup" },
  "daemon/src/routes/agent-images.ts|delete(callback)|entry.sourcePath": { count: 1, why: JIM_WORKSPACE },
  "daemon/src/routes/agent-images.ts|post(callback)|entry.sourcePath": { count: 1, why: `${JIM_WORKSPACE} (prune)` },
  // child_process sites whose command word is not a literal, or child_process functions used as values (CoS rulings 1-2, 2026-11-19)
  "cli/src/ask-wake.ts|<anonymous>|cmd": { count: 1, why: "runs the wake command buildWakeCommand makes (`codex exec resume ...` or `claude -p --resume ...`); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/bin-wrapper.ts|canLoadInstalledNative|node": { count: 1, why: "re-runs or probes the CLI under a node binary it found; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/bin-wrapper.ts|maybeReexecWithSiblingNode|preferredNode": { count: 1, why: "re-runs or probes the CLI under a node binary it found; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/commands/daemon.ts|readProcessState|execFileSync": { count: 1, why: "node:child_process execFileSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/commands/daemon.ts|spawn|cmd": { count: 1, why: "the daemon command's spawn port: starts the daemon process it is given; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/commands/doctor.ts|exec|c": { count: 2, why: "the doctor's exec port: runs the check command lines doctor builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/commands/doctor.ts|probeNativeSqliteForReal|spawnSync": { count: 1, why: "node:child_process spawnSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/commands/human.ts|realRun|command": { count: 1, why: "the human verb's run port; its one call is `rig-here kernel`; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/commands/preflight.ts|<anonymous>|c": { count: 1, why: "the preflight exec port: runs the check command lines preflight builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/commands/preflight.ts|<anonymous>|execSync": { count: 1, why: "node:child_process execSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/commands/rsi.ts|realRun|command": { count: 1, why: "the rsi verb's run port; its one call is `rig-here rsi`; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/commands/setup.ts|exec|cmd": { count: 1, why: "the setup exec port: runs the check and install command lines setup builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/commands/start.ts|<anonymous>|cmd": { count: 1, why: "the start command's exec port: runs the probe command lines start builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/commands/start.ts|action(callback)|execSync": { count: 1, why: "node:child_process execSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/commands/ui.ts|exec|execFile": { count: 2, why: "node:child_process execFile handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/cross-host-executor.ts|runCrossHostCommand|nodeSpawn": { count: 1, why: "node:child_process nodeSpawn handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/daemon-auto-start.ts|<anonymous>|cmd": { count: 1, why: "the auto-start exec port: runs the probe command lines it builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/daemon-auto-start.ts|prepareDaemonAutoStart|execSync": { count: 1, why: "node:child_process execSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/lib/bundle-source.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified at module scope; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/lib/file-transfer.ts|runFileCopy|nodeSpawn": { count: 1, why: "node:child_process nodeSpawn handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/node-runtime-gate.ts|openNativeDatabase|spawnSync": { count: 1, why: "node:child_process spawnSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/shared-tui.ts|<anonymous>|hc": { count: 2, why: "runs the hc binary (hc ls, hc attach) found on PATH; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/system-preflight.ts|quietPreflightExec|cmd": { count: 1, why: "the system preflight's exec: runs the check command lines it builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/terminal-columns.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified at module scope; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "cli/src/tmux-health.ts|probeHcInstallAsync|`hc ${HC_VERSION_ARGS.join(\" \")}`": { count: 1, why: "the install probe's injected exec, called with `hc --version` only (HC_VERSION_ARGS, checked at load against HC_CORE_AUTOSTART); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "cli/src/tmux-health.ts|probeHcInstall|`hc ${HC_VERSION_ARGS.join(\" \")}`": { count: 1, why: "the install probe's injected exec, called with `hc --version` only (HC_VERSION_ARGS, checked at load against HC_CORE_AUTOSTART); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/bounded-probe-exec.ts|<anonymous>|cmd": { count: 1, why: "the bounded probe runner: runs the probe command line it is given, in its own process group, under a time limit; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/codex-resume.ts|<anonymous>|execSync": { count: 1, why: "node:child_process execSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/codex-resume.ts|runSyncSite(callback)|cmd": { count: 1, why: "runs the codex version / resume probe command line it builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/codex-runtime-adapter.ts|defaultProfilePreflight|execSync": { count: 1, why: "node:child_process execSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/codex-runtime-adapter.ts|runSyncSite(callback)|cmd": { count: 1, why: "runs the codex profile preflight command line it builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/hc-core-watch.ts|<anonymous>|options.hcPath ?? \"hc\"": { count: 1, why: "runs `<hc> server start` with the configured hc path; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/hc-runtime-requirements.ts|probeCodexVersion(callback)|execFile": { count: 1, why: "node:child_process execFile handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/native-inbox-os.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified at module scope; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/pi-runner.ts|piLaunchCapabilityError(callback)|command": { count: 1, why: "runs the pi runtime command (its launch, a capability probe, `--version`); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/pi-runner.ts|run|file": { count: 1, why: "runs the pi runtime command (its launch, a capability probe, `--version`); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/pi-runner.ts|spawnChild|command": { count: 1, why: "runs the pi runtime command (its launch, a capability probe, `--version`); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/preflight-exec.ts|<module>|exec": { count: 1, why: "node:child_process exec promisified at module scope; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/seat-runtime-probe.ts|<anonymous>|file": { count: 1, why: "runs a seat runtime's resolved executable with `--version`; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/seat-runtime-probe.ts|<anonymous>|resolved.path": { count: 1, why: "runs a seat runtime's resolved executable with `--version`; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/adapters/tmux-exec.ts|<module>|exec": { count: 1, why: "node:child_process exec promisified at module scope; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/adapters/tmux-exec.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified at module scope; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/domain/bootstrap-orchestrator.ts|BootstrapOrchestrator.handlePodAwareSpec|execSync": { count: 1, why: "node:child_process execSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/domain/bootstrap-orchestrator.ts|runSyncSite(callback)|cmd": { count: 1, why: "runs the runtime version probe command lines the bootstrap builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/domain/claude-managed-launch.ts|<anonymous>|context.executable": { count: 1, why: "runs the managed claude executable with `--help`; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/domain/codex-daemon-support.ts|probeCodexDaemonSupport(callback)|execFile": { count: 1, why: "node:child_process execFile handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/domain/codex-profile-preflight.ts|verifyCodexProfileLoads|cmd": { count: 1, why: "runs the codex profile check command line it builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/domain/codex-thread-id.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified at module scope; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/domain/execution-view.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified at module scope; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/domain/kernel-boot.ts|defaultProbeRuntimes|exec": { count: 2, why: "node:child_process exec handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/domain/native-process-executable.ts|<module>|execFile": { count: 1, why: "node:child_process execFile promisified at module scope; used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/domain/provider/claude-auth-status-reader.ts|<anonymous>|file": { count: 1, why: "runs the claude executable with `auth status --json`; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/domain/rigspec-preflight.ts|piVersionWarning|RUNTIME_COMMANDS[\"pi\"]!": { count: 1, why: "runs a runtime's own command (RUNTIME_COMMANDS) to read its version; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/domain/rigspec-preflight.ts|verifyOmpRuntimeAvailable|RUNTIME_COMMANDS[\"omp\"]!": { count: 1, why: "runs a runtime's own command (RUNTIME_COMMANDS) to read its version; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/domain/terminal/herdr-app-provider.ts|<anonymous>|file": { count: 1, why: "runs the herdr app binary (ls, do <command>); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/domain/terminal/herdr-app-provider.ts|do|binary": { count: 1, why: "runs the herdr app binary (ls, do <command>); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/domain/terminal/herdr-app-provider.ts|ls|binary": { count: 1, why: "runs the herdr app binary (ls, do <command>); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/domain/tmux-option-defaults.ts|runSyncSite(callback)|`command -v ${bin}`": { count: 1, why: "runs `command -v <bin>` to find a binary; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/routes/rigspec.ts|post(callback)|execSync": { count: 1, why: "node:child_process execSync handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
  "daemon/src/routes/rigspec.ts|runSyncSite(callback)|cmd": { count: 1, why: "runs the runtime version probe command lines the route builds; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "daemon/src/startup.ts|<anonymous>|cmd": { count: 1, why: "the ask service's exec port (startup.ts composition root): runs the wake command it is given; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "tui/src/main.ts|<anonymous>|cliExecutable": { count: 3, why: "runs the rig CLI's own executable (config get, crash-cart, daemon start); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "tui/src/main.ts|performCrashCart|cliExecutable": { count: 1, why: "runs the rig CLI's own executable (config get, crash-cart, daemon start); its command word is not a literal, so it is listed (CoS ruling 2)" },
  "tui/src/specs/launch.ts|<anonymous>|command.executable": { count: 1, why: "runs the spec launch's executable (the rig CLI) with the launch arguments; its command word is not a literal, so it is listed (CoS ruling 2)" },
  "tui/src/terminals/open-window.ts|openTerminalInWindow|execFile": { count: 1, why: "node:child_process execFile handed on (a default, a deps object, a destructured dynamic import or promisify); used as a value, so its later calls are not traced and it is listed (CoS ruling 1, fail closed)" },
};

/** Non-recursive forced deletes in product sources, by file. */
const SINGLE_SRC: Record<string, number> = {
  "cli/src/commands/host.ts": 1, "cli/src/commands/proof.ts": 1, "cli/src/lib/bundle-configuration.ts": 1, "cli/src/lib/codex-auth.ts": 2,
  "cli/src/lib/scope/mission-composition.ts": 1, "cli/src/lib/scope/slice-claims.ts": 1, "cli/src/node-runtime-gate.ts": 1,
  "daemon/src/adapters/activity-endpoint-file.ts": 1, "daemon/src/adapters/boot-instant-file-store.ts": 1, "daemon/src/adapters/hook-seen-store.ts": 3,
  "daemon/src/adapters/node-shim-files.ts": 1, "daemon/src/adapters/seat-lease-store.ts": 1, "daemon/src/adapters/stub-runner.ts": 1,
  "daemon/src/domain/builtin-policy-reference.ts": 1, "daemon/src/domain/credential-file.ts": 1, "daemon/src/domain/skill-catalog.ts": 2, // was 3 until workspaces-727 (a9498e7cd) removed one
  "daemon/src/domain/workspace/project-registration.ts": 1, "daemon/src/routes/hosts.ts": 1,
};

describe("a recursive delete of a computed path deletes only what its caller made (workspaces-42t)", () => {
  it("product sources: every recursive delete is provable or listed with its reason, and the list is exact", () => {
    // Fail closed (verify-sec F5): every package (a folder of packages/ with a package.json) has a src that is read without error and
    // yields files; a root that cannot be read throws here instead of dropping out.
    const packages = readdirSync(PACKAGES, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(PACKAGES, e.name, "package.json"))).map((e) => e.name);
    expect(packages.sort()).toEqual(expect.arrayContaining(["cli", "daemon", "tui", "ui"]));
    const perRoot = packages.map((p) => ({ p, files: sources(join(PACKAGES, p, "src")) }));
    for (const { p, files } of perRoot) expect(files.length, `packages/${p}/src yields no source file`).toBeGreaterThan(0);
    const files = perRoot.flatMap((r) => r.files);
    const scans = files.map((f) => ({ file: relative(PACKAGES, f).replace(/\\/g, "/"), scan: scanDeletes(relative(PACKAGES, f).replace(/\\/g, "/"), readFileSync(f, "utf8")) }));
    const found = scans.flatMap((x) => x.scan.recursive);
    // CoS ruling 3: eval and Function / new Function are refused in product sources (none existed when this was added).
    expect(scans.filter((x) => x.scan.dynamicCode > 0).map((x) => x.file), "eval / new Function in product sources").toEqual([]);
    const single = Object.fromEntries(scans.filter((x) => x.scan.forcedSingle > 0).map((x) => [x.file, x.scan.forcedSingle]));
    expect(single, "non-recursive forced deletes, by file (verify-sec F2: kept in the global census)").toEqual(SINGLE_SRC);
    const unprovable: Record<string, number> = {};
    for (const d of found.filter((x) => !x.provable)) unprovable[d.key] = (unprovable[d.key] ?? 0) + 1;
    expect(unprovable).toEqual(Object.fromEntries(Object.entries(LISTED).map(([k, { count }]) => [k, count])));
    // Positive controls: the census reads the product tree (well over a thousand files) and finds provable deletes in it, so an
    // exact list cannot come from a census that read nothing.
    expect(files.length).toBeGreaterThan(1000);
    expect(found.filter((x) => x.provable).length, JSON.stringify(found.filter((x) => x.provable).map((x) => x.key))).toBeGreaterThanOrEqual(10);
  });

  const keyOf = (body: string): Array<[string, boolean]> => scanDeletes("row.ts", body).recursive.map((d) => [d.target, d.provable]);
  it.each([
    ["a mkdtemp directory itself", `function f() { const dir = mkdtempSync(join(tmpdir(), "x-")); rmSync(dir, { recursive: true, force: true }); }`, [["dir", true]]],
    ["a literal path inside one", `function f() { const dir = fs.mkdtempSync(p); fs.rmSync(join(dir, "sub", "x"), { recursive: true }); }`, [[`join(dir, "sub", "x")`, true]]],
    ["the temp root itself is not made here", `function f() { rmSync(tmpdir(), { recursive: true, force: true }); }`, [["tmpdir()", false]]],
    ["the parent of a mkdtemp directory", `function f() { const dir = mkdtempSync(p); rmSync(dirname(dir), { recursive: true }); }`, [["dirname(dir)", false]]],
    ["a part that climbs out", `function f() { const dir = mkdtempSync(p); rmSync(join(dir, ".."), { recursive: true }); }`, [[`join(dir, "..")`, false]]],
    ["a computed part", `function f(name: string) { const dir = mkdtempSync(p); rmSync(join(dir, name), { recursive: true }); }`, [["join(dir, name)", false]]],
    ["a parameter", `function f(dir: string) { rmSync(dir, { recursive: true, force: true }); }`, [["dir", false]]],
    ["a later assignment of something else", `function f() { let dir = mkdtempSync(p); dir = tmpdir(); rmSync(dir, { recursive: true }); }`, [["dir", false]]],
    ["an assignment in a closure", `function f() { let dir = mkdtempSync(p); const g = () => { dir = "/"; }; g(); rmSync(dir, { recursive: true }); }`, [["dir", false]]],
    ["null first, then mkdtemp, through an alias", `function f() { let tmp: string | null = null; const root = mkdtempSync(p); tmp = root; if (tmp) rmSync(tmp, { recursive: true }); }`, [["tmp", true]]],
    ["an awaited promise mkdtemp", `async function f() { const dir = await mkdtemp(p); await rm(dir, { recursive: true, force: true }); }`, [["dir", true]]],
    ["a field", `class C { d = ""; f() { rmSync(this.d, { recursive: true }); } }`, [["this.d", false]]],
    ["recursive: false is not a tree delete", `function f(p: string) { rmSync(p, { recursive: false, force: true }); }`, []],
    ["force alone is not a tree delete", `function f(p: string) { rmSync(p, { force: true }); }`, []],
    ["computed options are counted", `function f(p: string, o: object) { rmSync(p, o); }`, [["p", false]]],
    ["rimraf", `function f(p: string) { rimrafSync(p); }`, [["p", false]]],
    ["a shell rm -rf", `function f(p: string) { execFileSync("rm", ["-rf", p]); }`, [[`["-rf", p]`, false]]],
    // verify-sec F1: any write the parser does not fully read makes the target unprovable.
    ["a destructuring assignment in a closure", `function f() { let t = mkdtempSync(p); const g = () => { [t] = ["/"]; }; g(); rmSync(t, { recursive: true }); }`, [["t", false]]],
    ["an object destructuring assignment", `function f() { let t = mkdtempSync(p); ({ t } = { t: "/" }); rmSync(t, { recursive: true }); }`, [["t", false]]],
    ["a for..of reassignment", `function f() { let t = mkdtempSync(p); for (t of ["/"]) {} rmSync(t, { recursive: true }); }`, [["t", false]]],
    ["a for..in reassignment", `function f() { let t = mkdtempSync(p); for (t in { "/": 1 }) {} rmSync(t, { recursive: true }); }`, [["t", false]]],
    ["a compound assignment", `function f() { let t = mkdtempSync(p); t += "/.."; rmSync(t, { recursive: true }); }`, [["t", false]]],
    ["a for..of declaration of the same name", `function f() { const t = mkdtempSync(p); rmSync(t, { recursive: true }); for (const t of ["/"]) rmSync(t, { recursive: true }); }`, [["t", false], ["t", false]]],
    ["a read in a pattern is not a write", `function f() { const t = mkdtempSync(p); g([t], { t }); rmSync(t, { recursive: true }); }`, [["t", true]]],
    // verify-sec F2: options and commands it cannot fully read count as recursive.
    ["recursive: false then a spread", `function f(p: string, o: object) { rmSync(p, { recursive: false, ...o }); }`, [["p", false]]],
    ["a computed recursive key", `function f(p: string) { rmSync(p, { ["recursive"]: true }); }`, [["p", false]]],
    ["a quoted recursive key", `function f(p: string) { rmSync(p, { "recursive": true }); }`, [["p", false]]],
    ["rm --recursive", `function f(p: string) { execFileSync("rm", ["--recursive", p]); }`, [[`["--recursive", p]`, false]]],
    ["/bin/rm -rf", `function f(p: string) { execFileSync("/bin/rm", ["-rf", p]); }`, [[`["-rf", p]`, false]]],
    ["rm in a shell string", `function f(p: string) { execSync("rm -rf " + p); }`, [[`"rm -rf " + p`, false]]],
    // verify-sec (2nd re-review): every other way to reach a delete counts as a tree delete (CoS rulings 1-2)
    ["an import alias of rmSync", `import { rmSync as deleteTree } from "node:fs"; function f() { const d = mkdtempSync(p); deleteTree(d, { recursive: true }); }`, [["deleteTree(d, { recursive: true })", false]]],
    ["a computed member on fs", `import fs from "node:fs"; function f(p: string) { fs["rmSync"](p, { recursive: true }); }`, [[`fs["rmSync"](p, { recursive: true })`, false]]],
    ["a computed key on fs", `import * as fs from "node:fs"; function f(p: string, k: "rmSync") { fs[k](p); }`, [["fs[k](p)", false]]],
    ["rmSync through .call", `import fs from "node:fs"; function f(p: string) { fs.rmSync.call(fs, p, { recursive: true }); }`, [["fs.rmSync", false]]],
    ["rmSync handed on as a value", `import fs from "node:fs"; function f(p: string) { [p].forEach(fs.rmSync); }`, [["fs.rmSync", false]]],
    ["a destructured rm from fs/promises", `import fsp from "node:fs/promises"; const { rm } = fsp; async function f(p: string) { await rm(p, { force: true }); }`, [["rm", false]]],
    ["a rimraf import under any name", `import nuke from "rimraf"; function f(p: string) { nuke(p); }`, [["nuke(p)", false]]],
    ["a const command word that is rm", `import { execFileSync } from "node:child_process"; const command = "rm"; function f(p: string) { execFileSync(command, ["-rf", p]); }`, [[`["-rf", p]`, false]]],
    ["a template command line", `import { execSync } from "node:child_process"; const command = "rm"; function f(p: string) { execSync(\`\${command} -rf \${p}\`); }`, [["`${command} -rf ${p}`", false]]],
    ["an aliased child_process call with a computed command", `import { execFileSync as run } from "node:child_process"; function f(c: string) { run(c, []); }`, [["c", false]]],
    ["a child_process function as a value", `import { execFile } from "node:child_process"; import { promisify } from "node:util"; const go = promisify(execFile);`, [["execFile", false]]],
    ["process.execPath is node, not a delete", `import { execFileSync } from "node:child_process"; function f(a: string[]) { execFileSync(process.execPath, a); }`, []],
    ["a const command word that is not rm", `import { execFileSync } from "node:child_process"; const node = "node"; function f() { execFileSync(node, ["-v"]); }`, []],
    ["a command word given two values is not a literal", `import { execFileSync } from "node:child_process"; let c = "node"; c = pick(); function f() { execFileSync(c, ["-v"]); }`, [["c", false]]],
    ["rm with a computed operand", `function f(p: string) { execFileSync("rm", ["-f", p]); }`, [[`["-f", p]`, false]]],
  ] as const)("%s", (_name, body, want) => {
    expect(keyOf(body)).toEqual(want);
  });

  it("names a delete by its file, enclosing function and target (no line), so a move does not stale the list", () => {
    const body = `class Store { wipe(seat: string) { fs.rmSync(this.dir(seat), { recursive: true, force: true }); } }\nconst x = { removeDir: (p: string) => fs.rmSync(p, { recursive: true }) };`;
    expect(scanDeletes("a.ts", body).recursive.map((d) => d.key)).toEqual(["a.ts|Store.wipe|this.dir(seat)", "a.ts|removeDir|p"]);
    expect(scanDeletes("a.ts", body).forcedSingle).toBe(0);
    expect(scanDeletes("a.ts", `rmSync(f, { force: true }); rmSync(g, { force: true });`).forcedSingle).toBe(2);
    expect(scanDeletes("a.ts", `eval("1"); new Function("return 1"); Function("x");`).dynamicCode).toBe(3); // CoS ruling 3
    // a literal rm -f of one file is a single forced delete, not a tree one (verify-sec F2)
    expect(scanDeletes("a.ts", `execFileSync("rm", ["-f", "/tmp/x.sock"]);`)).toEqual({ recursive: [], forcedSingle: 1, dynamicCode: 0 });
    expect(scanDeletes("a.ts", `execFileSync("/bin/rm", ["-f", "/tmp/x.sock"]);`)).toEqual({ recursive: [], forcedSingle: 1, dynamicCode: 0 }); // a path to rm is rm
    // every word literal: --recursive alone decides it
    expect(scanDeletes("a.ts", `execFileSync("rm", ["--recursive", "/tmp/x"]);`).recursive.map((d) => d.provable)).toEqual([false]);
  });
});
