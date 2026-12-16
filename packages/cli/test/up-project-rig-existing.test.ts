// A project rig launched into a project that already has a stopped rig: rig up asks
// resume / fresh (or takes --on-existing), then runs that choice. Headless, it
// explains both commands and changes nothing.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { upCommand } from "../src/commands/up.js";
import { getCliVersion } from "../src/commands/bundle.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { mkTemp } from "./helpers/temp-roots.js";
import { must } from "./helpers/must.js";

function mockLifecycleDeps(): LifecycleDeps {
  return { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })),
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
}

async function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExitCode = process.exitCode;
  process.exitCode = undefined;
  console.log = (...args: unknown[]) => logs.push(args.join(" "));
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  try { await fn(); } finally { console.log = origLog; console.error = origErr; }
  const exitCode = process.exitCode;
  process.exitCode = origExitCode;
  return { logs, exitCode };
}

const FOREIGN_MESSAGE = 'A stopped rig named "eztrack" belongs to another folder (/q/eztrack/.workspaces/exec-cos), not to /p/foreign; this launch will not resume or replace it. Rename this project folder, or archive that rig first with \'rig archive old\'.';
const EXISTS_MESSAGE = 'This project already has a stopped rig named "eztrack". Resume it with \'rig up eztrack --existing\'. Or start fresh (archives it): add \'--on-existing fresh\'.';

describe("rig up — project rig with an existing stopped rig", () => {
  let server: http.Server;
  let port: number;
  let bodies: Record<string, unknown>[] = [];
  let seatPosts: { path: string; body: Record<string, unknown> }[] = [];
  let ambiguous = false;
  let awaiting = false;
  let refuseRetry = false;
  let tmp: string;
  let spec: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => { raw += c.toString("utf8"); });
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/api/up") {
          const body = JSON.parse(raw || "{}") as Record<string, unknown>;
          bodies.push(body);
          if (refuseRetry && (body["sourceRef"] === "eztrack" || body["onExisting"] === "fresh")) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" }));
            return;
          }
          if (body["cwdOverride"] === "/p/foreign") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ runId: "rf", status: "failed", code: "project_rig_foreign", errors: [FOREIGN_MESSAGE], warnings: [],
              stages: [{ stage: "resolve_spec", status: "failed", detail: { code: "project_rig_foreign" } }] }));
          } else if (body["sourceRef"] === "eztrack" && ambiguous) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: 'Multiple rigs named "eztrack" found (IDs: rig-a, rig-b). Use rig restore --rig <rigId> with a specific rig ID.', code: "ambiguous_name" }));
          } else if (body["sourceRef"] === "eztrack" && awaiting && !Array.isArray(body["freshLogicalIds"])) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ status: "restored", rigId: "old-rig", rigName: "eztrack", rigResult: "partially_restored", nodes: [{ logicalId: "exec.cos", status: "awaiting-decision", error: "unresumable" }], warnings: [] }));
          } else if (body["cwdOverride"] === undefined && body["sourceRef"] !== "eztrack") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ runId: "r0", status: "failed", code: "project_rig", errors: ["team is a project rig: launch it into a project with --cwd <project folder>."], warnings: [],
              stages: [{ stage: "resolve_spec", status: "failed", detail: { code: "project_rig" } }] }));
          } else if (body["sourceRef"] === "eztrack") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ status: "restored", rigId: "old-rig", rigName: "eztrack", rigResult: "fully_restored", nodes: [], warnings: [] }));
          } else if (body["onExisting"] === "fresh") {
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ runId: "r2", status: "completed", rigId: "new-rig", stages: [], errors: [], warnings: [] }));
          } else {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              runId: "r1", status: "failed", code: "project_rig_exists", errors: [EXISTS_MESSAGE], warnings: [],
              stages: [{ stage: "resolve_spec", status: "failed", detail: { code: "project_rig_exists", rigName: "eztrack", rigIds: ["old-rig"] } }],
            }));
          }
          return;
        }
        if (req.method === "POST" && req.url?.startsWith("/api/seat/launch/")) {
          seatPosts.push({ path: req.url, body: JSON.parse(raw || "{}") as Record<string, unknown> });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, status: "ready" }));
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((r) => { server.listen(0, "127.0.0.1", r); });
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => { server.close(); });

  beforeEach(() => {
    bodies = [];
    seatPosts = [];
    ambiguous = false;
    awaiting = false;
    refuseRetry = false;
    tmp = mkTemp(path.join(os.tmpdir(), "up-project-rig-"));
    spec = path.join(tmp, "rig.yaml");
    fs.writeFileSync(spec, "version: \"0.2\"\nname: team\nproject_rig: true\npods: []\nedges: []\n");
  });

  function makeCmd(promptProjectRigChoice?: (q: string) => Promise<"resume" | "fresh" | null>, promptYesNo?: (q: string) => Promise<boolean>): Command {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(upCommand({
      lifecycleDeps: {
        ...mockLifecycleDeps(),
        exists: vi.fn((p: string) => p === STATE_FILE),
        readFile: vi.fn((p: string) => p === STATE_FILE
          ? JSON.stringify({ pid: 123, port, db: "t.sqlite", startedAt: "2026-06-11T00:00:00Z" })
          : null),
      },
      clientFactory: (url: string) => new DaemonClient(url),
      promptProjectRigChoice,
      promptYesNo,
    }));
    return prog;
  }

  const up = (cmd: Command, ...extra: string[]) => captureLogs(() => cmd.parseAsync(["node", "rig", "up", spec, "--cwd", "/p/eztrack", ...extra]).then(() => undefined));

  it.each(["resume", "fresh"] as const)("prints daemon guidance when the %s retry is refused", async choice => {
    refuseRetry = true;
    const { logs, exitCode } = await up(makeCmd(() => Promise.resolve(choice)));
    expect(bodies).toHaveLength(2);
    expect(logs.join("\n")).toContain("Connect to the trusted tailnet first");
    expect(exitCode).toBe(2);
  });

  it("headless: explains both commands, changes nothing, exits 1", async () => {
    const { logs, exitCode } = await up(makeCmd());
    expect(logs.join("\n")).toContain(EXISTS_MESSAGE);
    expect(exitCode).toBe(1);
    expect(bodies).toHaveLength(1);
    expect(must(bodies[0], "bodies[0]")["onExisting"]).toBeUndefined();
  });

  it("asked, the answer fresh re-runs the launch with onExisting fresh", async () => {
    const ask = vi.fn(() => Promise.resolve("fresh" as const));
    const { exitCode } = await up(makeCmd(ask));
    expect(ask).toHaveBeenCalledWith(expect.stringContaining('stopped rig "eztrack"'));
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatchObject({ sourceRef: spec, cwdOverride: "/p/eztrack", onExisting: "fresh" });
    expect(exitCode).toBeUndefined();
  });

  it("asked, the answer resume brings the stopped rig back by name", async () => {
    const { exitCode } = await up(makeCmd(() => Promise.resolve("resume")));
    expect(bodies).toHaveLength(2);
    const resumeBody = must(bodies[1], "bodies[1]");
    expect(resumeBody["sourceRef"]).toBe("eztrack");
    expect(resumeBody["onExisting"]).toBeUndefined();
    expect(resumeBody["cwdOverride"]).toBeUndefined();
    expect(exitCode).toBeUndefined();
  });

  it("asked, any other answer cancels with nothing changed", async () => {
    const { logs, exitCode } = await up(makeCmd(() => Promise.resolve(null)));
    expect(logs.join("\n")).toContain("Cancelled; nothing was changed.");
    expect(bodies).toHaveLength(1);
    expect(exitCode).toBe(1);
  });

  it("--on-existing fresh sends the choice up front, without asking", async () => {
    const ask = vi.fn(() => Promise.resolve(null));
    await up(makeCmd(ask), "--on-existing", "fresh");
    expect(ask).not.toHaveBeenCalled();
    expect(bodies).toHaveLength(1);
    expect(must(bodies[0], "bodies[0]")["onExisting"]).toBe("fresh");
  });

  it("--on-existing resume resumes without asking", async () => {
    const ask = vi.fn(() => Promise.resolve(null));
    await up(makeCmd(ask), "--on-existing", "resume");
    expect(ask).not.toHaveBeenCalled();
    expect(bodies.map((b) => b["sourceRef"])).toEqual([spec, "eztrack"]);
  });

  // workspaces-egy6.10 (review F1): a bundle's min_cli_version is judged by the daemon against the version the CLI sends; a body without it is never judged.
  it("every /api/up body carries the CLI's version and does not skip the check", async () => {
    await up(makeCmd(() => Promise.resolve("fresh")));
    expect(bodies).toHaveLength(2);
    for (const body of bodies) expect(body).toMatchObject({ cliVersion: getCliVersion(), skipVersionCheck: false });
  });

  it("the resume body carries the CLI's version too", async () => {
    await up(makeCmd(() => Promise.resolve("resume")));
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatchObject({ sourceRef: "eztrack", cliVersion: getCliVersion(), skipVersionCheck: false });
  });

  it("--skip-version-check is the same override as on rig bundle install and rig bootstrap, sent in every body", async () => {
    await up(makeCmd(() => Promise.resolve("fresh")), "--skip-version-check");
    expect(bodies).toHaveLength(2);
    for (const body of bodies) expect(body).toMatchObject({ cliVersion: getCliVersion(), skipVersionCheck: true });
  });

  it("refuses an unknown --on-existing value before contacting the daemon", async () => {
    const { logs, exitCode } = await up(makeCmd(), "--on-existing", "maybe");
    expect(logs.join("\n")).toContain('--on-existing takes resume or fresh (got "maybe").');
    expect(exitCode).toBe(1);
    expect(bodies).toHaveLength(0);
  });

  it("a launch without --cwd prints the daemon's project-rig refusal as is", async () => {
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "up", spec]).then(() => undefined));
    expect(logs).toContain("team is a project rig: launch it into a project with --cwd <project folder>.");
    expect(logs.join("\n")).not.toContain("Up failed:");
    expect(exitCode).toBe(2);
  });

  it("--json never asks, even with a prompt available; it prints the daemon's answer and exits 1", async () => {
    const ask = vi.fn(() => Promise.resolve("fresh" as const));
    const { logs, exitCode } = await up(makeCmd(ask), "--json");
    expect(ask).not.toHaveBeenCalled();
    expect((JSON.parse(must(logs[0], "logs[0]")) as { code: string }).code).toBe("project_rig_exists");
    expect(bodies).toHaveLength(1);
    expect(exitCode).toBe(1);
  });

  it("after a resume, a seat's fresh start is launched on its own in the resumed rig, not the spec", async () => {
    awaiting = true;
    await up(makeCmd(() => Promise.resolve("resume"), () => Promise.resolve(true)));
    // The restore of the resumed rig runs once; the accepted seat is then started fresh on its own (a second whole-rig
    // restore would be refused while a sibling is live), and its ref names the resumed rig, not the spec.
    expect(bodies.map((b) => b["sourceRef"])).toEqual([spec, "eztrack"]);
    expect(seatPosts.map((p) => p.path)).toEqual(["/api/seat/launch/exec.cos%40eztrack"]);
    expect(must(seatPosts[0], "seatPosts[0]").body).toMatchObject({ fresh: true });
  });

  it("a same-named rig of another folder is explained as is, with nothing asked", async () => {
    const ask = vi.fn(() => Promise.resolve("fresh" as const));
    const { logs, exitCode } = await captureLogs(() => makeCmd(ask).parseAsync(["node", "rig", "up", spec, "--cwd", "/p/foreign"]).then(() => undefined));
    expect(ask).not.toHaveBeenCalled();
    expect(logs).toContain(FOREIGN_MESSAGE);
    expect(logs.join("\n")).not.toContain("Up failed:");
    expect(exitCode).toBe(2);
  });

  it("a resume that finds several rigs of the name says so without spec-validation advice", async () => {
    ambiguous = true;
    const { logs, exitCode } = await up(makeCmd(() => Promise.resolve("resume")));
    const out = logs.join("\n");
    expect(out).toContain('Multiple rigs named "eztrack" found');
    expect(out).not.toContain("rig spec validate");
    expect(exitCode).toBe(1);
  });
});

// OF-287 follow-up: --on-existing is no longer only about project rigs. Since OF-287, `fresh` is also the operator's explicit
// choice to replace a team whose seats all lost their terminals (spec or bundle), and without it rig up refuses that team.
describe("rig up --on-existing help", () => {
  const help = () => upCommand({ lifecycleDeps: mockLifecycleDeps(), clientFactory: () => new DaemonClient("http://127.0.0.1:1") }).helpInformation().replace(/\s+/g, " ");
  it("says it covers a project rig's stopped rig AND a team whose seats lost their terminals, and what happens without it", () => {
    const text = help();
    expect(text).toContain("--on-existing <choice>");
    expect(text).toMatch(/project rig whose project already has a stopped rig/);
    expect(text).toMatch(/spec or bundle whose existing team has lost every seat terminal/);
    expect(text).toContain("a bundle is installed in the --target folder; a team installed in another folder leaves that folder as it is");
    expect(text).toMatch(/refuses a spec or bundle over a team that has lost its terminals/);
    expect(text).toContain("rig up <name> --existing");
  });
  it("is the text of the option itself, not a project-rig-only sentence", () => {
    expect(help()).not.toMatch(/--on-existing <choice>\s+For a project rig/);
  });
});
