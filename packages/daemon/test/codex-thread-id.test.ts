import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { CodexThreadIdResolver, minTsOfProcessStartStamp } from "../src/domain/codex-thread-id.js";
import { sqliteCodexThreadLogStore } from "../src/adapters/sqlite-codex-thread-log-store.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { defaultInPlaceRestartIo } from "../src/adapters/node-in-place-restart-io.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const identity = "Sun Sep  6 23:52:32 2026";
const start = must(minTsOfProcessStartStamp(identity));
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-first-turn-")); roots.push(home);
  fs.mkdirSync(path.join(home, ".codex"));
  const logs = new Database(path.join(home, ".codex/logs_2.sqlite"));
  logs.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, process_uuid TEXT, thread_id TEXT)");
  const state = new Database(path.join(home, ".codex/state_5.sqlite"));
  state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT, rollout_path TEXT)");
  return {
    home,
    log: (id: string, ts = start + 1, pid = 60422) => logs.prepare("INSERT INTO logs (ts,ts_nanos,process_uuid,thread_id) VALUES (?,0,?,?)").run(ts, `pid:${String(pid)}:native-process`, id),
    thread: (id: string, source = "cli") => state.prepare("INSERT INTO threads VALUES (?,?,?)").run(id, source, `${home}/${id}.jsonl`),
    finish: (threadSources?: readonly string[]) => {
      logs.close(); state.close();
      return new CodexThreadIdResolver({ host: fixedHostEnvironment(), defaultHome: home, resolveHomeDirByPid: () => home, logStore: sqliteCodexThreadLogStore, clock: systemClock, monotonicClock: nodeMonotonicClock, ...(threadSources ? { threadSources } : {}) });
    },
    close: () => { logs.close(); state.close(); },
    /** workspaces-kox5: a resolver over an explicit Codex home (the in-place restart's form), optionally with other thread sources. */
    finishHome: (threadSources?: readonly string[]) => {
      logs.close(); state.close();
      return new CodexThreadIdResolver({ host: fixedHostEnvironment(), codexHome: path.join(home, ".codex"), logStore: sqliteCodexThreadLogStore, clock: systemClock, monotonicClock: nodeMonotonicClock, ...(threadSources ? { threadSources } : {}) });
    },
  };
}

describe("native conversation identity excludes same-process auxiliary threads", () => {
  it("resolves the first native conversation while title generation is the newest log activity", async () => {
    const f = fixture(); f.thread("conversation"); f.log("conversation"); f.log("title", start + 2);
    expect(await f.finish().resolve(60422, identity)).toBe("conversation");
  });

  it.each(["no conversation", "unrelated process", "retired pid", "ambiguous start second", "non-CLI thread", "two conversations"])("refuses %s instead of selecting a recent rollout", async kind => {
    const f = fixture();
    if (kind !== "no conversation") f.thread("conversation", kind === "non-CLI thread" ? "exec" : "cli");
    f.log("conversation", kind === "retired pid" ? start - 1 : kind === "ambiguous start second" ? start : start + 1,
      kind === "unrelated process" ? 99999 : 60422);
    if (kind === "two conversations") { f.thread("second"); f.log("second", start + 2); }
    f.log("title", start + 3);
    expect(await f.finish().resolve(60422, identity)).toBeUndefined();
  });
});

describe("workspaces-kox5: a socket seat's app-server records its remote TUI's thread under `vscode`", () => {
  it("threadSources ['vscode'] resolves the app-server's conversation over an explicit Codex home", async () => {
    const f = fixture(); f.thread("conversation", "vscode"); f.log("conversation"); f.log("title", start + 2);
    expect(await f.finishHome(["vscode"]).resolve(60422, identity)).toBe("conversation");
  });

  it("the default stays the TUI's own cli threads: a vscode thread is not one", async () => {
    const f = fixture(); f.thread("conversation", "vscode"); f.log("conversation");
    expect(await f.finishHome().resolve(60422, identity)).toBeUndefined();
  });

  it("threadSources ['vscode'] does not take a cli thread", async () => {
    const f = fixture(); f.thread("conversation", "cli"); f.log("conversation");
    expect(await f.finishHome(["vscode"]).resolve(60422, identity)).toBeUndefined();
  });

  it("the restart's own io reads a socket seat's app-server thread, and only for app_server", async () => {
    const f = fixture(); f.thread("conversation", "vscode"); f.log("conversation"); f.close();
    const io = defaultInPlaceRestartIo(fixedHostEnvironment(), () => f.home);
    const codexHome = path.join(f.home, ".codex");
    expect(await io.readThreadId(60422, identity, codexHome, "app_server")).toBe("conversation");
    expect(await io.readThreadId(60422, identity, codexHome)).toBeUndefined();
  });

  it("threadSources reaches the default-home search too", async () => {
    const f = fixture(); f.thread("conversation", "vscode"); f.log("conversation");
    expect(await f.finish(["vscode"]).resolve(60422, identity)).toBe("conversation");
  });
});
