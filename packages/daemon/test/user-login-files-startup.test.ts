// workspaces-oqgv: a files.allowlist root that covers the user's HOME must not serve the runtime logins the daemon itself resolves
// there. This file boots the real createDaemon with a scratch HOME holding fake logins at every location a runtime adapter reads
// (the default and the configured one each), and reads them through GET /api/files/read under a root over that HOME.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logicalId } from "../src/domain/logical-id.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

describe("workspaces-oqgv: createDaemon refuses the user's runtime logins under a root over HOME", () => {
  const scratch: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  const logins = {
    defaults: [
      ".codex/auth.json", ".codex/config.toml", ".codex/auth-profiles/work.json",
      ".claude/.credentials.json", ".claude.json",
      ".pi-durable/token",
      ".pi/agent/auth.json", ".pi/agent/models.json",
    ],
    configured: [
      "codex-home/auth.json", "codex-home/config.toml", "codex-home/auth-profiles/work.json",
      "claude-home/.credentials.json", "claude-home/.claude.json",
      "pi-agent/auth.json", "pi-agent/models.json",
    ],
  };

  async function bootOver(userHome: string, configured: boolean, env: Record<string, string> = {}) {
    for (const rel of [...logins.defaults, ...(configured ? logins.configured : [])]) {
      mkdirSync(dirname(join(userHome, rel)), { recursive: true });
      writeFileSync(join(userHome, rel), `secret-${rel}\n`);
    }
    writeFileSync(join(userHome, "plain.md"), "# plain\n");
    const instance = join(userHome, "instance");
    mkdirSync(instance);
    vi.stubEnv("OPENRIG_HOME", instance);
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    vi.resetModules();
    vi.stubEnv("HOME", userHome);
    if (configured) {
      vi.stubEnv("CODEX_HOME", join(userHome, "codex-home"));
      vi.stubEnv("CLAUDE_CONFIG_DIR", join(userHome, "claude-home"));
      vi.stubEnv("OPENRIG_PI_OPERATOR_LOGIN_DIR", join(userHome, "pi-agent"));
    }
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `user:${realpathSync(userHome)}`);
    const { createDaemon } = await import("../src/startup.js");
    return createDaemon({ dbPath: join(instance, "openrig.sqlite"), tmuxExec: () => Promise.resolve("") });
  }

  /** The answer to a read, as "<status> served" when the body carries a secret, else "<status> <error code>". */
  async function answer(app: { request: (url: string) => Response | Promise<Response> }, rel: string): Promise<string> {
    const res = await app.request(`/api/files/read?root=user&path=${encodeURIComponent(rel)}`);
    const text = await res.text();
    return text.includes("secret-") ? `${String(res.status)} served` : `${String(res.status)} ${(JSON.parse(text) as { error?: string }).error ?? ""}`;
  }

  async function withUserHome<T>(run: (userHome: string) => Promise<T>): Promise<T> {
    const userHome = mkdtempSync(join(tmpdir(), "oqgv-startup-userhome-"));
    scratch.push(userHome);
    return run(userHome);
  }

  it("protects the daemon Pi runtime override and refuses an unplaceable one", () => withUserHome(async (userHome) => {
    const runtimeDir = join(userHome, "runtime-pi");
    mkdirSync(runtimeDir);
    for (const name of ["auth.json", "models.json"]) writeFileSync(join(runtimeDir, name), `secret-${name}`);
    const { app, db } = await bootOver(userHome, false, { PI_CODING_AGENT_DIR: runtimeDir });
    try {
      for (const name of ["auth.json", "models.json"]) {
        const rel = `runtime-pi/${name}`;
        expect(await answer(app, rel)).toBe("403 path_protected");
        const asset = await app.request(`/api/files/asset?root=user&path=${encodeURIComponent(rel)}`);
        expect(asset.status).toBe(403);
      }
      symlinkSync(join(runtimeDir, "auth.json"), join(userHome, "linked-pi-auth"));
      expect(await answer(app, "linked-pi-auth")).toBe("403 path_protected");
      expect(await answer(app, "plain.md")).toBe("200 ");
      vi.stubEnv("PI_CODING_AGENT_DIR", "relative/pi");
      const res = await app.request("/api/files/read?root=user&path=plain.md");
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("PI_CODING_AGENT_DIR");
    } finally { db.close(); vi.resetModules(); }
  }));

  // With a location configured, the default one keeps its login (a ~/.codex/auth.json left from before CODEX_HOME is still a login), so
  // the configured row also reads every default.
  it.each([
    ["default", false, [".codex/sessions/2026/record.jsonl", ".claude/projects/work/record.jsonl"]],
    ["configured", true, ["codex-home/sessions/2026/record.jsonl", "claude-home/projects/work/record.jsonl"]],
  ])("protects %s runtime conversation folders under a HOME allowlist", async (_name, configured, files) => {
    const userHome = mkdtempSync(join(tmpdir(), "oqgv-startup-userhome-"));
    scratch.push(userHome);
    for (const rel of files) {
      mkdirSync(dirname(join(userHome, rel)), { recursive: true });
      writeFileSync(join(userHome, rel), `secret-${rel}\n`);
    }
    const { app, db } = await bootOver(userHome, configured);
    try {
      for (const rel of files) {
        expect(await answer(app, rel), rel).toBe("403 path_protected");
        for (const [route, target] of [["list", dirname(rel)], ["asset", rel]] as const) {
          const response = await app.request(`/api/files/${route}?root=user&path=${encodeURIComponent(target)}`);
          expect(response.status, `${route} ${target}`).toBe(403);
          expect(await response.json()).toMatchObject({ error: "path_protected" });
        }
      }
      expect((await app.request("/api/files/read?root=user&path=plain.md")).status).toBe(200);
    } finally {
      db.close();
      vi.resetModules();
    }
  });

  it("protects a symlinked Claude conversation folder through its real path", () => withUserHome(async (userHome) => {
    const claudeHome = join(userHome, "claude-home");
    const realFolder = join(userHome, "conversation-store");
    mkdirSync(claudeHome);
    mkdirSync(join(realFolder, "work"), { recursive: true });
    writeFileSync(join(realFolder, "work", "record.jsonl"), "secret-symlinked-conversation\n");
    symlinkSync(realFolder, join(claudeHome, "projects"));
    const { app, db } = await bootOver(userHome, true);
    try {
      expect(await answer(app, "conversation-store/work/record.jsonl")).toBe("403 path_protected");
      expect(await answer(app, "plain.md")).toBe("200 ");
    } finally {
      db.close();
      vi.resetModules();
    }
  }));

  it("protects a seat Claude home added after startup", () => withUserHome(async (userHome) => {
    const seatHome = join(userHome, "seat-conversation-home");
    const rel = "seat-conversation-home/projects/work/record.jsonl";
    mkdirSync(dirname(join(userHome, rel)), { recursive: true });
    writeFileSync(join(userHome, rel), "secret-seat-conversation\n");
    const { app, db } = await bootOver(userHome, false);
    try {
      expect(await answer(app, rel)).toBe("200 served");
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      repo.addNode(repo.createRig("conversation").id, logicalId("dev.impl"), { claudeConfigDir: seatHome });
      expect(await answer(app, rel)).toBe("403 path_protected");
      expect((await app.request("/api/files/read?root=user&path=plain.md")).status).toBe(200);
    } finally {
      db.close();
      vi.resetModules();
    }
  }));

  it.each([
    ["the default locations", false, logins.defaults],
    ["the configured locations (CODEX_HOME, CLAUDE_CONFIG_DIR, pi.operator_login_dir), and the defaults beside them", true, [...logins.defaults, ...logins.configured]],
  ])("%s answer 403 path_protected; an ordinary file beside them reads", async (_label, configured, files) => {
    const userHome = mkdtempSync(join(tmpdir(), "oqgv-startup-userhome-"));
    scratch.push(userHome);
    const { app, db } = await bootOver(userHome, configured);
    try {
      const answers: Record<string, string> = {};
      for (const rel of files) answers[rel] = await answer(app, rel);
      expect(answers).toEqual(Object.fromEntries(files.map((rel) => [rel, "403 path_protected"])));
      expect((await app.request("/api/files/read?root=user&path=plain.md")).status).toBe(200);
    } finally {
      db.close();
      vi.resetModules();
    }
  });

  // The saved Codex logins (rig auth: <CODEX_HOME>/auth-profiles/<name>.json) are refused as a folder: a list of it, not only each file.
  it("a list of the saved Codex logins folder answers 403 path_protected; a list of the Codex home beside it does not", () => withUserHome(async (userHome) => {
    const { app, db } = await bootOver(userHome, false);
    try {
      expect((await app.request("/api/files/list?root=user&path=.codex%2Fauth-profiles")).status).toBe(403);
      expect((await app.request("/api/files/list?root=user&path=.codex")).status).toBe(200);
    } finally {
      db.close();
      vi.resetModules();
    }
  }));

  // Ruling 3: the list is matched by real path, so a login reached through a link is refused whichever path reaches it.
  it("a link to a login, a Codex seat's linked auth.json and a login under a linked Codex home answer 403 path_protected", () => withUserHome(async (userHome) => {
    const realCodex = join(userHome, "real-codex");
    mkdirSync(realCodex);
    writeFileSync(join(realCodex, "auth.json"), "secret-real-codex-auth\n");
    symlinkSync(realCodex, join(userHome, "codex-link"));
    mkdirSync(join(userHome, "links"));
    const { app, db } = await bootOver(userHome, false, { CODEX_HOME: join(userHome, "codex-link") });
    try {
      symlinkSync(join(userHome, ".pi-durable", "token"), join(userHome, "links", "token"));
      // A Codex seat's home links auth.json to the shared login (codex-seat-home.ts); its real path is outside codex-seats/.
      const seatHome = join(userHome, "instance", "codex-seats", "ops");
      mkdirSync(seatHome, { recursive: true });
      symlinkSync(join(userHome, "codex-link", "auth.json"), join(seatHome, "auth.json"));
      const files = ["real-codex/auth.json", "codex-link/auth.json", "links/token", "instance/codex-seats/ops/auth.json"];
      const answers: Record<string, string> = {};
      for (const rel of files) answers[rel] = await answer(app, rel);
      expect(answers).toEqual(Object.fromEntries(files.map((rel) => [rel, "403 path_protected"])));
      expect(await answer(app, "plain.md")).toBe("200 ");
    } finally {
      db.close();
      vi.resetModules();
    }
  }));

  // Ruling 2: the seat Claude homes are read at every check, so a seat given its own home after startup is covered at once.
  it("a seat given its own Claude home after startup has its .credentials.json refused", () => withUserHome(async (userHome) => {
    const seatClaude = join(userHome, "seat-claude");
    mkdirSync(seatClaude);
    writeFileSync(join(seatClaude, ".credentials.json"), "secret-seat-claude\n");
    const { app, db } = await bootOver(userHome, false);
    try {
      expect(await answer(app, "seat-claude/.credentials.json")).toBe("200 served");
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      repo.addNode(repo.createRig("oqgv").id, logicalId("dev.impl"), { claudeConfigDir: seatClaude });
      expect(await answer(app, "seat-claude/.credentials.json")).toBe("403 path_protected");
      expect(await answer(app, "plain.md")).toBe("200 ");
    } finally {
      db.close();
      vi.resetModules();
    }
  }));

  // Ruling 1: a list the daemon cannot build refuses every path, never judges one against a partial list.
  it("a Claude home it cannot place (a relative CLAUDE_CONFIG_DIR) refuses every read, the ordinary file included", () => withUserHome(async (userHome) => {
    const { app, db } = await bootOver(userHome, false, { CLAUDE_CONFIG_DIR: "rel-claude" });
    try {
      for (const rel of [".codex/auth.json", "plain.md"]) expect(await answer(app, rel), rel).toBe("403 path_protected");
    } finally {
      db.close();
      vi.resetModules();
    }
  }));

  it("a failed read of the seat Claude homes refuses every read, the ordinary file included", () => withUserHome(async (userHome) => {
    const { app, db } = await bootOver(userHome, false);
    try {
      expect(await answer(app, "plain.md")).toBe("200 ");
      db.exec("ALTER TABLE nodes RENAME TO nodes_unreadable");
      for (const rel of [".codex/auth.json", "plain.md"]) expect(await answer(app, rel), rel).toBe("403 path_protected");
    } finally {
      db.close();
      vi.resetModules();
    }
  }));



  it.each([
    "codex/auth.json", "codex/config.toml", "codex/auth-profiles/work.json", "codex/sessions/work.jsonl",
    "claude/.credentials.json", "claude/.claude.json", "claude/projects/work.jsonl",
  ])("protects physical and lexical runtime path %s through symlink followed by dot-dot", (file) => withUserHome(async (userHome) => {
    mkdirSync(join(userHome, "actual", "nested"), { recursive: true });
    mkdirSync(join(userHome, "links"));
    symlinkSync(join(userHome, "actual", "nested"), join(userHome, "links", "jump"));
    for (const location of ["actual", "links"]) {
      const target = join(userHome, location, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `secret-${file}`);
    }
    const raw = `${userHome}/links/jump/..`;
    const { app, db } = await bootOver(userHome, false, {
      CODEX_HOME: `${raw}/codex`, CLAUDE_CONFIG_DIR: `${raw}/claude`, OPENRIG_PI_OPERATOR_LOGIN_DIR: `${raw}/pi`,
    });
    try {
      for (const location of ["actual", "links"]) expect(await answer(app, `${location}/${file}`), `${location}/${file}`).toBe("403 path_protected");
      expect(await answer(app, "plain.md")).toBe("200 ");
    } finally {
      db.close();
      vi.resetModules();
    }
  }));

  it.each(["auth.json", "models.json"])("protects Pi %s through a valid linked operator directory and its real path", (file) => withUserHome(async (userHome) => {
    mkdirSync(join(userHome, "real", "pi"), { recursive: true });
    mkdirSync(join(userHome, "links"));
    writeFileSync(join(userHome, "real", "pi", file), `secret-pi-${file}`);
    symlinkSync(join(userHome, "real", "pi"), join(userHome, "links", "pi"));
    const { app, db } = await bootOver(userHome, false, { OPENRIG_PI_OPERATOR_LOGIN_DIR: join(userHome, "links", "pi") });
    try {
      for (const location of ["links/pi", "real/pi"]) expect(await answer(app, `${location}/${file}`), location).toBe("403 path_protected");
      expect(await answer(app, "plain.md")).toBe("200 ");
    } finally { db.close(); vi.resetModules(); }
  }));

  // Ruling 1 for the setting: pi.operator_login_dir is read at every check, and a failed read refuses rather than drops the login.
  it("a settings file that becomes unreadable after startup refuses every read, the ordinary file included", () => withUserHome(async (userHome) => {
    const { app, db } = await bootOver(userHome, false);
    try {
      expect(await answer(app, "plain.md")).toBe("200 ");
      writeFileSync(join(userHome, "instance", "config.json"), "{ not json", { mode: 0o600 });
      for (const rel of [".codex/auth.json", "plain.md"]) expect(await answer(app, rel), rel).toBe("403 path_protected");
    } finally {
      db.close();
      vi.resetModules();
    }
  }));

  it("an invalid pi.operator_login_dir (env or hand-edited config.json) refuses every read instead of silently dropping protection (workspaces-mm6ov)", async () => {
    await withUserHome(async (userHome) => {
      const envBoot = await bootOver(userHome, false, { OPENRIG_PI_OPERATOR_LOGIN_DIR: "rel-pi" });
      try {
        for (const rel of [".codex/auth.json", "plain.md"]) expect(await answer(envBoot.app, rel), `env ${rel}`).toBe("403 path_protected");
      } finally {
        envBoot.db.close();
        vi.resetModules();
      }
    });

    vi.unstubAllEnvs();
    await withUserHome(async (userHome) => {
      const fileBoot = await bootOver(userHome, false);
      try {
        expect(await answer(fileBoot.app, "plain.md")).toBe("200 ");
        writeFileSync(join(userHome, "instance", "config.json"), JSON.stringify({ pi: { operatorLoginDir: "rel-pi" } }), { mode: 0o600 });
        for (const rel of [".codex/auth.json", "plain.md"]) expect(await answer(fileBoot.app, rel), `file ${rel}`).toBe("403 path_protected");
        writeFileSync(join(userHome, "instance", "config.json"), JSON.stringify({ pi: { operatorLoginDir: "/abs\0pi" } }), { mode: 0o600 });
        for (const rel of [".codex/auth.json", "plain.md"]) expect(await answer(fileBoot.app, rel), `nul ${rel}`).toBe("403 path_protected");
      } finally {
        fileBoot.db.close();
        vi.resetModules();
      }
    });
  });

  // workspaces-39r49 batch 10 (mm6ov P5 trim): untrimmed pi.operator_login_dir in config.json must fail closed instead of accepting whitespace.
  it("an untrimmed pi.operator_login_dir in hand-edited config.json refuses every read (workspaces-39r49 b10 P5)", () => withUserHome(async (userHome) => {
    const fileBoot = await bootOver(userHome, false);
    try {
      expect(await answer(fileBoot.app, "plain.md")).toBe("200 ");
      writeFileSync(join(userHome, "instance", "config.json"), JSON.stringify({ pi: { operatorLoginDir: "/abs/pi " } }), { mode: 0o600 });
      for (const rel of [".codex/auth.json", "plain.md"]) expect(await answer(fileBoot.app, rel), `untrimmed ${rel}`).toBe("403 path_protected");
    } finally {
      fileBoot.db.close();
      vi.resetModules();
    }
  }));
});
