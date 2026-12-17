import { describe, it, expect, vi, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import {
  TerminalSessionBroker,
  TerminalBrokerRegistry,
  screenSnapshotEscape,
  cursorPositionEscape,
  type BrokerTmux,
  type TerminalSubscriber,
} from "../src/terminal/TerminalSessionBroker.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

// ---- test doubles -----------------------------------------------------------

interface FakeSub extends TerminalSubscriber {
  received: string[];
  closed: { code: number; reason: string }[];
}

/** How long a row waits for the broker to deliver what it is waiting for (workspaces-o9o.110). A row passes as soon as its condition holds;
 *  this bound only ends a real hang, inside the 20 s test timeout. It was 1 s against a 10 ms poll, and a full suite on a loaded host missed it. */
const DELIVERY_WAIT_MS = 15_000;

function makeSub(): FakeSub {
  const received: string[] = [];
  const closed: { code: number; reason: string }[] = [];
  return {
    received,
    closed,
    send: (d: string) => { received.push(d); },
    close: (code: number, reason: string) => { closed.push({ code, reason }); },
  };
}

function makeTmux(overrides: Partial<BrokerTmux> = {}): BrokerTmux {
  return {
    hasSession: () => Promise.resolve(true),
    setWindowOption: () => Promise.resolve({ ok: true }),
    resizeWindow: () => Promise.resolve({ ok: true }),
    startPipePane: () => Promise.resolve({ ok: true }),
    stopPipePane: () => Promise.resolve({ ok: true }),
    sendKeys: () => Promise.resolve({ ok: true }),
    sendText: () => Promise.resolve({ ok: true }),
    capturePaneScreen: () => Promise.resolve(null),
    getPaneCursorPosition: () => Promise.resolve(null),
    capturePaneContent: () => Promise.resolve(null),
    ...overrides,
  };
}

// Track brokers created so we always tear down (clears intervals + temp files).
const liveBrokers: TerminalSessionBroker[] = [];
function track(b: TerminalSessionBroker): TerminalSessionBroker {
  liveBrokers.push(b);
  return b;
}
afterEach(() => {
  for (const b of liveBrokers.splice(0)) b.dispose();
});

// ---- pure cursor-safe seed helpers (test #9 row-drift discriminator) --------

describe("cursor-safe seed helpers", () => {
  it("cursorPositionEscape emits a 1-based absolute cursor move", () => {
    expect(cursorPositionEscape(0, 0)).toBe("\x1b[1;1H");
    expect(cursorPositionEscape(4, 7)).toBe("\x1b[8;5H");
  });

  it("screenSnapshotEscape paints each row with an ABSOLUTE move (no row drift)", () => {
    const out = screenSnapshotEscape("alpha\nbeta\ngamma", { x: 2, y: 1, height: 24 });
    expect(out.startsWith("\x1b[2J")).toBe(true);
    expect(out).toContain("\x1b[1;1Halpha");
    expect(out).toContain("\x1b[2;1Hbeta");
    expect(out).toContain("\x1b[3;1Hgamma");
    expect(out.endsWith(cursorPositionEscape(2, 1))).toBe(true);
  });

  it("keeps only the last `height` rows when rows exceed height (scroll-safe)", () => {
    const out = screenSnapshotEscape(["r1", "r2", "r3", "r4", "r5"].join("\n"), { x: 0, y: 0, height: 2 });
    expect(out).not.toContain("r1");
    expect(out).not.toContain("r3");
    expect(out).toContain("\x1b[1;1Hr4");
    expect(out).toContain("\x1b[2;1Hr5");
  });

  it("normalizes CRLF and drops exactly one trailing newline; null cursor homes", () => {
    expect(screenSnapshotEscape("a\r\nb\r\n", null)).toBe("\x1b[2J\x1b[1;1Ha\x1b[2;1Hb\x1b[H");
  });
});

// ---- broker behavior --------------------------------------------------------

describe("TerminalSessionBroker", () => {
  it("test 1: fans output bytes out to ALL subscribers", async () => {
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux(), { pollMs: 10 }));
    const a = makeSub();
    const b = makeSub();
    await broker.attach(a);
    await broker.attach(b);

    const path = must(broker.pipeOutputPath);
    expect(path).toBeTruthy();
    fs.appendFileSync(path, "hello-world");

    await vi.waitFor(() => {
      expect(a.received.join("")).toContain("hello-world");
      expect(b.received.join("")).toContain("hello-world");
    }, { timeout: DELIVERY_WAIT_MS });
  });

  it("test 2: a 2nd subscriber does NOT start a second pipe-pane", async () => {
    const startPipePane = vi.fn(() => Promise.resolve({ ok: true as const }));
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({ startPipePane }), { pollMs: 10 }));
    await broker.attach(makeSub());
    await broker.attach(makeSub());
    expect(startPipePane).toHaveBeenCalledOnce();
    expect(broker.subscriberCount).toBe(2);
  });

  it("test 3: input from a subscriber forwards to tmux sendText / sendKeys", async () => {
    const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({ sendText, sendKeys }), { pollMs: 10 }));
    await broker.attach(makeSub());

    await broker.input({ type: "text", text: "echo hi" });
    await broker.input({ type: "keys", keys: ["Enter"] });

    expect(sendText).toHaveBeenCalledWith("dev@rig", "echo hi");
    expect(sendKeys).toHaveBeenCalledWith("dev@rig", ["Enter"]);
  });

  it("test 3b: serializes rapid input before calling tmux (ordering preserved)", async () => {
    const order: string[] = [];
    const sendText = vi.fn(async (_n: string, t: string) => {
      await new Promise((r) => setTimeout(r, t === "e" ? 20 : 0));
      order.push(t);
      return { ok: true as const };
    });
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({ sendText }), { pollMs: 10 }));
    await broker.attach(makeSub());

    void broker.input({ type: "text", text: "e" });
    void broker.input({ type: "text", text: "c" });
    void broker.input({ type: "text", text: "h" });
    await broker.input({ type: "text", text: "o" });

    expect(order.join("")).toBe("echo");
  });

  it("test 4: disconnecting one subscriber keeps the broker alive for the rest", async () => {
    const stopPipePane = vi.fn(() => Promise.resolve({ ok: true as const }));
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({ stopPipePane }), { pollMs: 10 }));
    const a = makeSub();
    const b = makeSub();
    await broker.attach(a);
    await broker.attach(b);

    broker.detach(a);
    expect(broker.subscriberCount).toBe(1);
    expect(stopPipePane).not.toHaveBeenCalled();

    fs.appendFileSync(must(broker.pipeOutputPath), "still-live");
    await vi.waitFor(() => {
      expect(b.received.join("")).toContain("still-live");
    }, { timeout: DELIVERY_WAIT_MS });
    expect(a.received.join("")).not.toContain("still-live");
  });

  it("test 5: the FINAL disconnect stops pipe-pane and deletes the temp file", async () => {
    const stopPipePane = vi.fn(() => Promise.resolve({ ok: true as const }));
    const broker = new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({ stopPipePane }), { pollMs: 10 });
    const a = makeSub();
    await broker.attach(a);
    const path = must(broker.pipeOutputPath);
    expect(fs.existsSync(path)).toBe(true);

    broker.detach(a);
    await vi.waitFor(() => {
      expect(stopPipePane).toHaveBeenCalledWith("dev@rig");
      expect(fs.existsSync(path)).toBe(false);
    }, { timeout: DELIVERY_WAIT_MS });
    expect(broker.subscriberCount).toBe(0);
  });

  it("test 6: session death closes ALL subscribers honestly (1001), no silent stale-live", async () => {
    let alive = true;
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({ hasSession: () => Promise.resolve(alive) }), {
      pollMs: 10,
      livenessMs: 20,
    }));
    const a = makeSub();
    const b = makeSub();
    await broker.attach(a);
    await broker.attach(b);

    alive = false;
    await vi.waitFor(() => {
      expect(a.closed[0]?.code).toBe(1001);
      expect(b.closed[0]?.code).toBe(1001);
    }, { timeout: DELIVERY_WAIT_MS });
    expect(a.closed[0]?.reason).toContain("terminated");
  });

  it("test 7 (broker side): input has no resize path — a resize never reaches tmux.resizeWindow via input", async () => {
    const resizeWindow = vi.fn(() => Promise.resolve({ ok: true as const }));
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({ resizeWindow }), { pollMs: 10 }));
    await broker.attach(makeSub());
    resizeWindow.mockClear(); // ignore the one canonical-geometry resize at open
    // The broker input API only accepts keys/text; there is no client-driven resize.
    await broker.input({ type: "text", text: "x" });
    expect(resizeWindow).not.toHaveBeenCalled();
  });

  it("test 7b: canonical geometry is set ONCE at open (window-size manual + 120xN, NOT aggressive-resize)", async () => {
    const setWindowOption = vi.fn(() => Promise.resolve({ ok: true as const }));
    const resizeWindow = vi.fn(() => Promise.resolve({ ok: true as const }));
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({ setWindowOption, resizeWindow }), {
      pollMs: 10,
      cols: 120,
      rows: 40,
    }));
    await broker.attach(makeSub());
    await broker.attach(makeSub());

    expect(resizeWindow).toHaveBeenCalledOnce();
    expect(resizeWindow).toHaveBeenCalledWith("dev@rig", 120, 40);
    expect(setWindowOption).toHaveBeenCalledWith("dev@rig", "window-size", "manual");
    // aggressive-resize fights fixed geometry (shrinks to smallest client) — must NOT be set.
    expect(setWindowOption).not.toHaveBeenCalledWith("dev@rig", "aggressive-resize", expect.anything());
  });

  it("test 8: seeds on FIRST attach with NO resize message, as the first bytes the subscriber sees", async () => {
    const tmux = makeTmux({
      capturePaneScreen: () => Promise.resolve("line one\nline two"),
      getPaneCursorPosition: () => Promise.resolve({ x: 3, y: 1, width: 120, height: 40 }),
    });
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), tmux, { pollMs: 10 }));
    const a = makeSub();
    await broker.attach(a);

    expect(a.received[0]).toBe(screenSnapshotEscape("line one\nline two", { x: 3, y: 1, height: 40 }));
    expect(must(a.received[0]).startsWith("\x1b[2J")).toBe(true);
  });

  it("test 8b: EACH subscriber gets its own seed (2nd subscriber seeded too, no shared pipe)", async () => {
    const tmux = makeTmux({ capturePaneScreen: () => Promise.resolve("screen") });
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), tmux, { pollMs: 10 }));
    const a = makeSub();
    const b = makeSub();
    await broker.attach(a);
    await broker.attach(b);
    expect(a.received[0]).toContain("screen");
    expect(b.received[0]).toContain("screen");
  });

  it("test 9: the seed uses the VISIBLE-screen capture + cursor (absolute paint), never scrollback", async () => {
    const capturePaneScreen = vi.fn(() => Promise.resolve("r1\nr2\nr3"));
    const getPaneCursorPosition = vi.fn(() => Promise.resolve({ x: 1, y: 2, width: 80, height: 24 }));
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({ capturePaneScreen, getPaneCursorPosition }), {
      pollMs: 10,
    }));
    const a = makeSub();
    await broker.attach(a);

    expect(capturePaneScreen).toHaveBeenCalledWith("dev@rig");
    const seed = must(a.received[0]);
    expect(seed).toContain("\x1b[1;1Hr1");
    expect(seed).toContain("\x1b[3;1Hr3");
    expect(seed.endsWith(cursorPositionEscape(1, 2))).toBe(true);
  });

  it("test 11: a pipe-pane failure leaks no temp file, closes the subscriber, and evicts the broker", async () => {
    let evicted: string | null = null;
    const broker = new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({
      startPipePane: () => Promise.resolve({ ok: false, code: "session_not_found", message: "gone" }),
    }), { pollMs: 10, onEmpty: (n) => { evicted = n; } });
    const a = makeSub();
    await broker.attach(a);

    const path = broker.pipeOutputPath;
    expect(a.closed[0]?.code).toBe(1011);
    expect(evicted).toBe("dev@rig");
    expect(broker.subscriberCount).toBe(0);
    if (path) expect(fs.existsSync(path)).toBe(false);
  });

  it("test 11b: a dead session at open closes the subscriber (1008, honest) and never starts a pipe", async () => {
    const startPipePane = vi.fn(() => Promise.resolve({ ok: true as const }));
    const broker = new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({ hasSession: () => Promise.resolve(false), startPipePane }), {
      pollMs: 10,
    });
    const a = makeSub();
    await broker.attach(a);
    // 1008 (policy / session genuinely absent) mirrors the pre-broker route, distinct
    // from 1011 (server-side pipe failure) below.
    expect(a.closed[0]?.code).toBe(1008);
    expect(a.closed[0]?.reason).toContain("session not found");
    expect(startPipePane).not.toHaveBeenCalled();
  });
});

// ---- registry: create-if-absent + eviction ---------------------------------

// workspaces-rxn (from the kgu census): on a tmux host the broker's pipe-pane output file was a PREDICTABLE name directly in the shared
// system temp dir ("openrig-term-<session>-<ms>.log"), created without O_EXCL. Another local user could pre-create it (a link, or a file of
// their own) and read or redirect a seat's terminal output. It now lives in a private directory (mkdtemp, 0700), created exclusively at 0600.
describe("the tmux broker's output file is private (workspaces-rxn)", () => {
  const capture = () => {
    const seen: { file: string | null } = { file: null };
    const tmux = makeTmux({ startPipePane: (_name, file) => { seen.file = file; return Promise.resolve({ ok: true }); } });
    return { seen, tmux };
  };

  it("is created exclusively at 0600 inside a private directory (0700, this user's), never directly in the shared temp dir", async () => {
    const { seen, tmux } = capture();
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), tmux));
    await broker.attach(makeSub());
    const file = must(seen.file);
    expect(file).toBeTruthy();
    const dir = nodePath.dirname(file);
    expect(dir).not.toBe(os.tmpdir());
    expect(fs.lstatSync(dir).isDirectory()).toBe(true);
    expect(fs.lstatSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.lstatSync(dir).uid).toBe(process.getuid?.());
    expect(fs.lstatSync(file).isFile()).toBe(true);
    expect(fs.lstatSync(file).mode & 0o777).toBe(0o600);
  });

  it("a link planted at the old predictable name is never written through: its target keeps its bytes", async () => {
    // The whole row runs under a PRIVATE temp root (TMPDIR -> a fresh mkdtemp directory), so the planted old-style name and the broker's
    // own directory are both inside it and nothing is planted in the shared temp dir (verify-sec / CoS nit, rxn). Cleanup unlinks the exact
    // files it made and rmdir's the directories (empty-only): no recursive delete.
    const privateTmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "rxn-private-tmp-"));
    const savedTmpdir = process.env["TMPDIR"];
    process.env["TMPDIR"] = privateTmp;
    const fixed = 1_700_000_000_123;
    const spy = vi.spyOn(Date, "now").mockReturnValue(fixed);
    const victimDir = fs.mkdtempSync(nodePath.join(privateTmp, "rxn-victim-"));
    const victim = nodePath.join(victimDir, "victim.txt");
    const planted = nodePath.join(privateTmp, `openrig-term-dev@rig-${String(fixed)}.log`);
    let broker: TerminalSessionBroker | null = null;
    try {
      expect(os.tmpdir()).toBe(privateTmp);  // the planted name below is where the old code would have written
      fs.writeFileSync(victim, "keep me\n", { mode: 0o600 });
      fs.symlinkSync(victim, planted);
      const { tmux } = capture();
      broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), tmux));
      await broker.attach(makeSub()).catch(() => undefined);
      expect(fs.readFileSync(victim, "utf8")).toBe("keep me\n");
    } finally {
      broker?.dispose();  // its own file and directory go first (unlink + rmdir), so privateTmp can be emptied
      spy.mockRestore();
      if (savedTmpdir === undefined) delete process.env["TMPDIR"]; else process.env["TMPDIR"] = savedTmpdir;
      for (const p of [planted, victim]) { try { fs.unlinkSync(p); } catch { /* not made, or already gone */ } }
      for (const d of [victimDir, privateTmp]) { try { fs.rmdirSync(d); } catch { /* not empty or already gone: left in place */ } }
    }
  });

  it("a pipe-pane that fails to start leaves neither the output file nor its private directory behind", async () => {
    const seen: { file: string | null } = { file: null };
    const tmux = makeTmux({ startPipePane: (_name, file) => { seen.file = file; return Promise.resolve({ ok: false as const, code: "pipe_failed", message: "no pane" }); } });
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), tmux));
    await broker.attach(makeSub()).catch(() => undefined);
    expect(seen.file).toBeTruthy();
    expect(fs.existsSync(must(seen.file))).toBe(false);
    expect(nodePath.dirname(must(seen.file))).not.toBe(os.tmpdir());
    expect(fs.existsSync(nodePath.dirname(must(seen.file)))).toBe(false);
  });

  it("teardown removes the output file and its private directory", async () => {
    const { seen, tmux } = capture();
    const broker = new TerminalSessionBroker(mintSessionName("dev@rig"), tmux);
    await broker.attach(makeSub());
    const file = must(seen.file);
    broker.dispose();
    expect(fs.existsSync(file)).toBe(false);
    expect(nodePath.dirname(file)).not.toBe(os.tmpdir());
    expect(fs.existsSync(nodePath.dirname(file))).toBe(false);
  });
});

describe("TerminalBrokerRegistry", () => {
  it.each(["probe", "pipe"])("evicts a rejected %s attach, cleans resources, and permits retry", async (stage) => {
    let fail = true;
    const captured: { outputPath: string | null } = { outputPath: null };
    const fault = new Error("attach unavailable");
    const reg = new TerminalBrokerRegistry(makeTmux({
      hasSession: (name) => {
        if (name === "failed@rig" && fail && stage === "probe") return Promise.reject(fault);
        return Promise.resolve(true);
      },
      startPipePane: (name, file) => {
        if (name === "failed@rig") {
          captured.outputPath = file;
          if (fail && stage === "pipe") return Promise.reject(fault);
        }
        return Promise.resolve({ ok: true });
      },
    }));
    const healthy = track(await reg.attach(mintSessionName("healthy@rig"), makeSub()));
    const first = reg.attach(mintSessionName("failed@rig"), makeSub());
    const failed = track(must(reg.get(mintSessionName("failed@rig"))));
    const attempts = await Promise.allSettled([first, reg.attach(mintSessionName("failed@rig"), makeSub())]);
    expect(attempts).toEqual([
      { status: "rejected", reason: fault },
      { status: "rejected", reason: fault },
    ]);
    expect(failed.subscriberCount).toBe(0);
    expect(failed.pipeOutputPath).toBeNull();
    if (stage === "pipe") {
      expect(captured.outputPath).toBeTruthy();
      expect(fs.existsSync(must(captured.outputPath))).toBe(false);
    }
    expect(reg.get(mintSessionName("failed@rig"))).toBeUndefined();
    expect(reg.size).toBe(1);
    expect(reg.get(mintSessionName("healthy@rig"))).toBe(healthy);
    expect(healthy.subscriberCount).toBe(1);

    fail = false;
    const recovered = track(await reg.attach(mintSessionName("failed@rig"), makeSub()));
    expect(recovered).not.toBe(failed);
    expect(recovered.subscriberCount).toBe(1);
    expect(reg.size).toBe(2);
  });

  it("create-if-absent: two subscribers on one session share ONE broker / ONE pipe", async () => {
    const startPipePane = vi.fn(() => Promise.resolve({ ok: true as const }));
    const reg = new TerminalBrokerRegistry(makeTmux({ startPipePane }), { pollMs: 10 });
    const b1 = await reg.attach(mintSessionName("dev@rig"), makeSub());
    const b2 = await reg.attach(mintSessionName("dev@rig"), makeSub());
    expect(b1).toBe(b2);
    expect(reg.size).toBe(1);
    expect(startPipePane).toHaveBeenCalledOnce();
    b1.dispose();
  });

  it("distinct sessions get distinct brokers", async () => {
    const reg = new TerminalBrokerRegistry(makeTmux(), { pollMs: 10 });
    const b1 = await reg.attach(mintSessionName("a@rig"), makeSub());
    const b2 = await reg.attach(mintSessionName("b@rig"), makeSub());
    expect(b1).not.toBe(b2);
    expect(reg.size).toBe(2);
    b1.dispose();
    b2.dispose();
  });

  it("evicts a broker from the registry once its last subscriber detaches", async () => {
    const reg = new TerminalBrokerRegistry(makeTmux(), { pollMs: 10 });
    const sub = makeSub();
    const broker = await reg.attach(mintSessionName("dev@rig"), sub);
    expect(reg.size).toBe(1);
    broker.detach(sub);
    await vi.waitFor(() => {
      expect(reg.size).toBe(0);
    }, { timeout: DELIVERY_WAIT_MS });
  });
});

// ---- lifecycle hardening (dev1-guard watchpoints) ---------------------------

describe("TerminalSessionBroker - lifecycle hardening", () => {
  it("singleflight: CONCURRENT first attaches do not race into two pipes", async () => {
    // A delayed startPipePane widens the race window so all three attaches are
    // in flight together; the synchronous started-guard must still yield one pipe.
    const startPipePane = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return { ok: true as const };
    });
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({ startPipePane }), { pollMs: 10 }));
    await Promise.all([broker.attach(makeSub()), broker.attach(makeSub()), broker.attach(makeSub())]);
    expect(startPipePane).toHaveBeenCalledOnce();
    expect(broker.subscriberCount).toBe(3);
  });

  it("fanout isolation: a throwing subscriber does not break others and is detached", async () => {
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux(), { pollMs: 10 }));
    const good = makeSub();
    const bad: FakeSub = {
      received: [],
      closed: [],
      send: () => { throw new Error("dead socket"); },
      close: () => { return; },
    };
    await broker.attach(good);
    await broker.attach(bad);
    expect(broker.subscriberCount).toBe(2);

    fs.appendFileSync(must(broker.pipeOutputPath), "ISOLATION-DATA");
    await vi.waitFor(() => {
      expect(good.received.join("")).toContain("ISOLATION-DATA");
      expect(broker.subscriberCount).toBe(1); // the throwing subscriber was detached
    }, { timeout: DELIVERY_WAIT_MS });
  });

  // workspaces-zqai: the tail timer reaches teardown three calls deep (startTail -> fanout -> detach). A teardown that rejects
  // there (its onEmpty throws) is caught and logged, never left as an unhandled rejection.
  it("a teardown that rejects when the tail timer detaches the last subscriber is logged, not unhandled", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => { return; });
    try {
      const broker = new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux(), {
        pollMs: 10, onEmpty: () => { throw new Error("evict-boom"); },
      });
      const bad: FakeSub = { received: [], closed: [], send: () => { throw new Error("dead socket"); }, close: () => { return; } };
      await broker.attach(bad);
      fs.appendFileSync(must(broker.pipeOutputPath), "TAIL-DATA");
      await vi.waitFor(() => {
        expect(broker.subscriberCount).toBe(0);
        expect(warn.mock.calls.map((c) => String(c[0]))).toContain("[terminal-broker] teardown of dev@rig failed: evict-boom");
      }, { timeout: DELIVERY_WAIT_MS });
      await new Promise((r) => setTimeout(r, 20)); // let a stray rejection reach the process before asserting none did
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      warn.mockRestore();
    }
  });

  it("last-detach unlinks even a NON-EMPTY pipe file (AC-7 no temp leak)", async () => {
    const broker = new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux(), { pollMs: 10 });
    const a = makeSub();
    await broker.attach(a);
    const path = must(broker.pipeOutputPath);
    fs.appendFileSync(path, "real accumulated terminal output bytes");
    expect(fs.statSync(path).size).toBeGreaterThan(0);

    broker.detach(a);
    await vi.waitFor(() => {
      expect(fs.existsSync(path)).toBe(false);
    }, { timeout: DELIVERY_WAIT_MS });
  });

  it("registry: CONCURRENT attaches to one session share ONE broker / ONE pipe", async () => {
    const startPipePane = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return { ok: true as const };
    });
    const reg = new TerminalBrokerRegistry(makeTmux({ startPipePane }), { pollMs: 10 });
    const [b1, b2] = await Promise.all([
      reg.attach(mintSessionName("dev@rig"), makeSub()),
      reg.attach(mintSessionName("dev@rig"), makeSub()),
    ]);
    expect(b1).toBe(b2);
    expect(reg.size).toBe(1);
    expect(startPipePane).toHaveBeenCalledOnce();
    b1.dispose();
  });

  it("registry: attach AFTER final-close creates a FRESH broker (no stale reuse)", async () => {
    const reg = new TerminalBrokerRegistry(makeTmux(), { pollMs: 10 });
    const sub1 = makeSub();
    const first = await reg.attach(mintSessionName("dev@rig"), sub1);
    first.detach(sub1);
    await vi.waitFor(() => { expect(reg.size).toBe(0); }, { timeout: DELIVERY_WAIT_MS });

    const sub2 = makeSub();
    const second = await reg.attach(mintSessionName("dev@rig"), sub2);
    expect(second).not.toBe(first);
    expect(reg.size).toBe(1);
    second.dispose();
  });
});

// ---- AC-5 / FR-4 broker-owned shared history ring ---------------------------
// dev1-guard code-review BLOCKING: late subscribers must get the broker-owned
// shared recent-output history (the bytes that scrolled off the first
// subscriber), not only their own visible-screen capture + future fanout.
describe("TerminalSessionBroker - shared history ring (AC-5)", () => {
  it("a LATE subscriber receives the broker-owned history that scrolled off the first subscriber", async () => {
    const startPipePane = vi.fn(() => Promise.resolve({ ok: true as const }));
    // capturePaneScreen returns null so the ONLY path for B to see the
    // scrolled-off output is the broker-owned ring (not its own visible seed).
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({ startPipePane }), { pollMs: 10 }));
    const a = makeSub();
    await broker.attach(a);

    fs.appendFileSync(must(broker.pipeOutputPath), "HISTORY-A-SAW-THEN-SCROLLED-OFF");
    await vi.waitFor(() => {
      expect(a.received.join("")).toContain("HISTORY-A-SAW-THEN-SCROLLED-OFF");
    }, { timeout: DELIVERY_WAIT_MS });

    const b = makeSub();
    await broker.attach(b);

    // B must receive the broker-owned history even though its capturePaneScreen is null.
    expect(b.received.join("")).toContain("HISTORY-A-SAW-THEN-SCROLLED-OFF");
    // ...and still no second pipe (FR-1 preserved).
    expect(startPipePane).toHaveBeenCalledOnce();
  });

  it("a LATE subscriber skips unsafe TUI repaint history and receives the current screen snapshot", async () => {
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({
      capturePaneScreen: () => Promise.resolve("CURRENT SCREEN"),
      getPaneCursorPosition: () => Promise.resolve({ x: 0, y: 0, width: 120, height: 40 }),
    }), { pollMs: 10 }));
    const a = makeSub();
    await broker.attach(a);

    fs.appendFileSync(
      must(broker.pipeOutputPath),
      "\x1b[2J\x1b[12;1HSTALE TUI PROMPT\x1b[13;1Hoverpainted status",
    );
    await vi.waitFor(() => {
      expect(a.received.join("")).toContain("STALE TUI PROMPT");
    }, { timeout: DELIVERY_WAIT_MS });

    const b = makeSub();
    await broker.attach(b);
    const bSeed = b.received.join("");

    expect(bSeed).not.toContain("STALE TUI PROMPT");
    expect(bSeed).not.toContain("overpainted status");
    expect(bSeed).toContain("CURRENT SCREEN");
  });

  // workspaces-o9o.110: the delivery the late-subscriber row waits for came from a 10 ms poll, but the row allowed it only 1 s; on a loaded host
  // (a full suite beside other seats' suites) that window was missed once. The broker's poll is a seam: a poll slower than the old window
  // must not fail the row, because the row waits for the delivery itself.
  it("RED: the first subscriber's delivery, slower than the old 1 s window, still arrives and the late subscriber still gets the screen", async () => {
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({
      capturePaneScreen: () => Promise.resolve("CURRENT SCREEN"),
      getPaneCursorPosition: () => Promise.resolve({ x: 0, y: 0, width: 120, height: 40 }),
    }), { pollMs: 1_500 }));
    const a = makeSub();
    await broker.attach(a);
    fs.appendFileSync(must(broker.pipeOutputPath), "\x1b[2J\x1b[12;1HSTALE TUI PROMPT\x1b[13;1Hoverpainted status");
    await vi.waitFor(() => {
      expect(a.received.join("")).toContain("STALE TUI PROMPT");
    }, { timeout: DELIVERY_WAIT_MS });
    const b = makeSub();
    await broker.attach(b);
    expect(b.received.join("")).toContain("CURRENT SCREEN");
  });

  it("the history ring is bounded under sustained output", async () => {
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux(), { pollMs: 5, maxHistoryBytes: 2048 }));
    await broker.attach(makeSub());
    const path = must(broker.pipeOutputPath);
    for (let i = 0; i < 20; i++) {
      fs.appendFileSync(path, "Y".repeat(300)); // 300-byte chunks, each < the 2048 cap
      await new Promise((r) => setTimeout(r, 8));
    }
    expect(broker.historyByteLength).toBeGreaterThan(0);
    expect(broker.historyByteLength).toBeLessThanOrEqual(2048);
  });

  it("the history ring is cleared on final detach (no carry-over / leak)", async () => {
    const broker = new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux(), { pollMs: 10 });
    const a = makeSub();
    await broker.attach(a);
    fs.appendFileSync(must(broker.pipeOutputPath), "transient history");
    await vi.waitFor(() => { expect(broker.historyByteLength).toBeGreaterThan(0); }, { timeout: DELIVERY_WAIT_MS });

    broker.detach(a);
    await vi.waitFor(() => { expect(broker.historyByteLength).toBe(0); }, { timeout: DELIVERY_WAIT_MS });
  });
});

// ---- concurrent attach FAILURE (dev1-guard re-review watchpoint) ------------
// A concurrent later attach must not be left live on a torn-down broker when
// the shared open fails. All concurrent attaches await the same open result and
// every subscriber closes honestly (no-live-terminal-lies).
describe("TerminalSessionBroker - concurrent attach failure (honest close)", () => {
  it("concurrent first attaches with a DEAD session close ALL subscribers honestly (1008), none left live", async () => {
    let evicted = 0;
    const broker = new TerminalSessionBroker(mintSessionName("dead@rig"), makeTmux({
      hasSession: async () => { await new Promise((r) => setTimeout(r, 20)); return false; },
    }), { pollMs: 10, onEmpty: () => { evicted += 1; } });
    const a = makeSub();
    const b = makeSub();

    await Promise.all([broker.attach(a), broker.attach(b)]);

    expect(a.closed[0]?.code).toBe(1008);
    expect(b.closed[0]?.code).toBe(1008); // the co-waiter is NOT left live
    expect(broker.subscriberCount).toBe(0);
    expect(evicted).toBe(1); // evicted exactly once
  });

  it("concurrent first attaches with a PIPE-START failure close ALL subscribers (1011), no temp leak", async () => {
    const captured: { path: string | null } = { path: null };
    const broker = new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({
      startPipePane: async (_n: string, p: string) => {
        captured.path = p;
        await new Promise((r) => setTimeout(r, 20));
        return { ok: false as const, code: "pipe_fail", message: "pipe boom" };
      },
    }), { pollMs: 10 });
    const a = makeSub();
    const b = makeSub();

    await Promise.all([broker.attach(a), broker.attach(b)]);

    expect(a.closed[0]?.code).toBe(1011);
    expect(b.closed[0]?.code).toBe(1011);
    expect(broker.subscriberCount).toBe(0);
    if (captured.path) expect(fs.existsSync(captured.path)).toBe(false);
  });

  it("registry: concurrent attaches to a dead session close all and evict the broker (size 0)", async () => {
    const reg = new TerminalBrokerRegistry(makeTmux({
      hasSession: async () => { await new Promise((r) => setTimeout(r, 20)); return false; },
    }), { pollMs: 10 });
    const a = makeSub();
    const b = makeSub();

    await Promise.all([reg.attach(mintSessionName("dead@rig"), a), reg.attach(mintSessionName("dead@rig"), b)]);

    expect(a.closed[0]?.code).toBe(1008);
    expect(b.closed[0]?.code).toBe(1008);
    await vi.waitFor(() => { expect(reg.size).toBe(0); }, { timeout: DELIVERY_WAIT_MS });
  });
});

// ---- teardown-during-seed race (dev1-guard round-3 watchpoint) --------------
// A late attach blocked in its async seed must NOT be added to a broker that
// got torn down (session death / dispose) while the seed was pending - it must
// close honestly with the remembered teardown reason, never go live silently.
describe("TerminalSessionBroker - teardown during seed (honest close)", () => {
  it("a late attach blocked in seed while the session dies closes honestly (1001) and is NOT added", async () => {
    let releaseCapture!: () => void;
    const blocked: Promise<string | null> = new Promise((res) => { releaseCapture = () => { res("late-screen"); }; });
    let captureCalls = 0;
    let alive = true;
    let evicted = 0;
    const broker = new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({
      hasSession: () => Promise.resolve(alive),
      capturePaneScreen: () => {
        captureCalls += 1;
        // The FIRST subscriber's seed resolves immediately; the late
        // subscriber's seed blocks until we release it.
        return captureCalls === 1 ? Promise.resolve("first-screen") : blocked;
      },
    }), { pollMs: 10, livenessMs: 15, onEmpty: () => { evicted += 1; } });

    const a = makeSub();
    await broker.attach(a); // first subscriber attached, broker live + liveness running

    const b = makeSub();
    const bAttach = broker.attach(b); // blocks inside seed (capturePaneScreen)

    // Session dies while B is mid-seed; liveness fires and tears the broker down.
    alive = false;
    await vi.waitFor(() => { expect(a.closed[0]?.code).toBe(1001); }, { timeout: DELIVERY_WAIT_MS });

    releaseCapture(); // B's seed now resolves
    await bAttach;

    expect(b.closed[0]?.code).toBe(1001); // honest close with the remembered death reason
    expect(broker.subscriberCount).toBe(0); // B was NOT added to the dead broker
    expect(evicted).toBe(1);
  });
});

// ---- OPR.0.4.0.39 per-subscriber scroll-back (tmux capture-pane window) ------
// The live xterm screen is only the current `rows`; scrolling UP must show tmux
// SCROLLBACK. Because the broker fans ONE pipe out to many viewers, scroll-back is
// per-subscriber and READ-ONLY on the pane (capture-pane history window), not a
// pane-global copy-mode (which would freeze every viewer). A scrolled subscriber is
// painted a static history window and SKIPPED by the live fanout until it returns to
// the bottom (offset 0), where it repaints the live screen and rejoins the fanout.
describe("TerminalSessionBroker - per-subscriber scroll-back (OPR.0.4.0.39)", () => {
  it("scroll(offset>0) paints a BOTTOM-anchored tmux history window (offset lines up) to ONLY that subscriber", async () => {
    // Model REAL tmux: `capture-pane -p -S -N` returns a buffer that ENDS at the live
    // bottom and contains ~N lines of history ABOVE the visible screen PLUS the screen
    // (so ~N + rows lines). L1..L200 with L200 = the live bottom row.
    const BUF = Array.from({ length: 200 }, (_, i) => `L${String(i + 1)}`);
    const ROWS = 3;
    const capturePaneContent = vi.fn((_n: string, n: number) => {
      const count = Math.min(BUF.length, n + ROWS); // -S -N => ~N + rows lines, bottom-anchored
      return Promise.resolve(BUF.slice(BUF.length - count).join("\n"));
    });
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({ capturePaneContent }), { pollMs: 10, rows: ROWS }));
    const a = makeSub();
    const b = makeSub();
    await broker.attach(a);
    await broker.attach(b);
    const aBefore = a.received.length;
    const bBefore = b.received.length;

    await broker.scroll(a, 3); // wheel up 3 lines from the live bottom (L200)

    // Captures (offset + rows) = 3 + 3 = 6 lines back; the painted window is `rows` (3)
    // lines ending `offset` (3) ABOVE the live bottom: bottom row = L200 - 3 = L197,
    // so the window is L195..L197 (NOT the older top of the capture, NOT the live tail).
    expect(capturePaneContent).toHaveBeenCalledWith("dev@rig", 6);
    expect(a.received.length).toBe(aBefore + 1);
    const painted = must(a.received[a.received.length - 1]);
    expect(painted.startsWith("\x1b[2J")).toBe(true);
    expect(painted).toContain("\x1b[1;1HL195");
    expect(painted).toContain("\x1b[2;1HL196");
    expect(painted).toContain("\x1b[3;1HL197");
    expect(painted).not.toContain("L198"); // L198..L200 are within the offset (toward live)
    expect(painted).not.toContain("L194"); // above the rows-tall window
    // b (live, never scrolled) is untouched by a's scroll - per-subscriber.
    expect(b.received.length).toBe(bBefore);
  });

  it("a scrolled-back subscriber is SKIPPED by the live fanout; the live viewer still streams", async () => {
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({
      capturePaneContent: () => Promise.resolve("x1\nx2\nx3\nx4"),
    }), { pollMs: 10, rows: 3 }));
    const a = makeSub();
    const b = makeSub();
    await broker.attach(a);
    await broker.attach(b);

    await broker.scroll(a, 2); // a is now viewing a static history window
    const aAfterScroll = a.received.length;

    fs.appendFileSync(must(broker.pipeOutputPath), "LIVE-AFTER-SCROLL");
    await vi.waitFor(() => {
      expect(b.received.join("")).toContain("LIVE-AFTER-SCROLL");
    }, { timeout: DELIVERY_WAIT_MS });
    // a was scrolled back: the live byte must NOT overwrite its history view.
    expect(a.received.length).toBe(aAfterScroll);
    expect(a.received.join("")).not.toContain("LIVE-AFTER-SCROLL");
  });

  it("scroll(offset 0) repaints the live screen and the subscriber REJOINS the fanout", async () => {
    const capturePaneScreen = vi.fn(() => Promise.resolve("LIVE SCREEN"));
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({
      capturePaneContent: () => Promise.resolve("g1\ng2\ng3\ng4"),
      capturePaneScreen,
      getPaneCursorPosition: () => Promise.resolve({ x: 0, y: 0, width: 90, height: 3 }),
    }), { pollMs: 10, rows: 3 }));
    const a = makeSub();
    await broker.attach(a);

    await broker.scroll(a, 2); // into history (skipped by fanout)
    capturePaneScreen.mockClear();
    const beforeReturn = a.received.length;

    await broker.scroll(a, 0); // back to the live bottom

    expect(capturePaneScreen).toHaveBeenCalledWith("dev@rig");
    expect(a.received.length).toBe(beforeReturn + 1);
    expect(must(a.received[a.received.length - 1])).toContain("LIVE SCREEN");

    // ...and it rejoins the live fanout (no longer skipped).
    fs.appendFileSync(must(broker.pipeOutputPath), "BACK-TO-LIVE-STREAM");
    await vi.waitFor(() => {
      expect(a.received.join("")).toContain("BACK-TO-LIVE-STREAM");
    }, { timeout: DELIVERY_WAIT_MS });
  });

  it("scroll on an UNKNOWN subscriber is a no-op (never throws, sends nothing)", async () => {
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux(), { pollMs: 10, rows: 3 }));
    await broker.attach(makeSub());
    const ghost = makeSub(); // never attached
    await broker.scroll(ghost, 5);
    expect(ghost.received.length).toBe(0);
    expect(ghost.closed.length).toBe(0);
  });
});

// ---- workspaces-6pvj: a detach while the attach is in flight wins ------------------------------------------------------------------
// A viewer can go away while its attach still awaits the pipe open or its seed. That detach must count: the subscriber is never added,
// and when nobody else is live or still attaching the broker tears down (pipe stopped, output file and its private directory removed,
// evicted), instead of keeping a dead subscriber, its tail and liveness timers, and an openrig-term-* directory with no viewer.

/** A tmux double whose startPipePane waits until `release()`, recording the output file it was handed. */
function heldOpen(overrides: Partial<BrokerTmux> = {}) {
  let release!: () => void;
  const opened: Promise<void> = new Promise((r) => { release = r; });
  const seen: { file: string | null } = { file: null };
  const stopPipePane = vi.fn(() => Promise.resolve({ ok: true as const }));
  const tmux = makeTmux({
    startPipePane: async (_name, file) => { seen.file = file; await opened; return { ok: true as const }; },
    stopPipePane,
    ...overrides,
  });
  return { tmux, seen, stopPipePane, release: () => { release(); } };
}

describe("TerminalSessionBroker - a detach during attach wins (workspaces-6pvj)", () => {
  it("a subscriber detached while the pipe opens is never added or seeded, and the broker tears down and leaves no output directory", async () => {
    const capturePaneScreen = vi.fn(() => Promise.resolve("screen"));
    const { tmux, seen, stopPipePane, release } = heldOpen({ capturePaneScreen });
    let evicted = 0;
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), tmux, { pollMs: 10, onEmpty: () => { evicted += 1; } }));
    const sub = makeSub();
    const attaching = broker.attach(sub);
    await vi.waitFor(() => { expect(seen.file).toBeTruthy(); }, { timeout: DELIVERY_WAIT_MS });
    broker.detach(sub); // the viewer goes away mid-open
    release();
    await attaching;
    await vi.waitFor(() => { expect(evicted).toBe(1); }, { timeout: DELIVERY_WAIT_MS });
    expect(broker.subscriberCount).toBe(0);
    expect(capturePaneScreen).not.toHaveBeenCalled(); // a viewer that is gone is not seeded
    expect(stopPipePane).toHaveBeenCalledOnce();
    expect(broker.pipeOutputPath).toBeNull();
    expect(fs.existsSync(must(seen.file))).toBe(false);
    expect(fs.existsSync(nodePath.dirname(must(seen.file)))).toBe(false);
  });

  it("a subscriber detached while its seed is pending is never added, and the broker tears down", async () => {
    let releaseCapture!: () => void;
    const captured: Promise<string | null> = new Promise((r) => { releaseCapture = () => { r("screen"); }; });
    const seen: { file: string | null } = { file: null };
    let captureStarted = false;
    let evicted = 0;
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({
      startPipePane: (_name, file) => { seen.file = file; return Promise.resolve({ ok: true as const }); },
      capturePaneScreen: () => { captureStarted = true; return captured; },
    }), { pollMs: 10, onEmpty: () => { evicted += 1; } }));
    const sub = makeSub();
    const attaching = broker.attach(sub);
    await vi.waitFor(() => { expect(captureStarted).toBe(true); }, { timeout: DELIVERY_WAIT_MS });
    broker.detach(sub); // the viewer goes away mid-seed
    releaseCapture();
    await attaching;
    await vi.waitFor(() => { expect(evicted).toBe(1); }, { timeout: DELIVERY_WAIT_MS });
    expect(broker.subscriberCount).toBe(0);
    expect(fs.existsSync(nodePath.dirname(must(seen.file)))).toBe(false);
  });

  it("co-waiters: one of two attaches detached mid-open leaves only the other live, and its later detach tears down", async () => {
    const { tmux, seen, release } = heldOpen();
    let evicted = 0;
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), tmux, { pollMs: 10, onEmpty: () => { evicted += 1; } }));
    const gone = makeSub();
    const stays = makeSub();
    const attachingGone = broker.attach(gone);
    const attachingStays = broker.attach(stays);
    await vi.waitFor(() => { expect(seen.file).toBeTruthy(); }, { timeout: DELIVERY_WAIT_MS });
    broker.detach(gone);
    release();
    await Promise.all([attachingGone, attachingStays]);
    expect(broker.subscriberCount).toBe(1);
    expect(stays.closed).toEqual([]);
    expect(fs.existsSync(must(seen.file))).toBe(true); // the live viewer keeps the pipe
    fs.appendFileSync(must(seen.file), "after-open");
    await vi.waitFor(() => { expect(stays.received.join("")).toContain("after-open"); }, { timeout: DELIVERY_WAIT_MS });
    expect(gone.received.join("")).not.toContain("after-open");
    expect(evicted).toBe(0);
    broker.detach(stays);
    await vi.waitFor(() => { expect(evicted).toBe(1); }, { timeout: DELIVERY_WAIT_MS });
    expect(fs.existsSync(nodePath.dirname(must(seen.file)))).toBe(false);
  });

  it("the last live viewer leaving while another is still seeding does not end the broker: the late viewer joins live", async () => {
    let releaseCapture!: () => void;
    const blocked: Promise<string | null> = new Promise((r) => { releaseCapture = () => { r("late-screen"); }; });
    let captureCalls = 0;
    const seen: { file: string | null } = { file: null };
    let evicted = 0;
    const broker = track(new TerminalSessionBroker(mintSessionName("dev@rig"), makeTmux({
      startPipePane: (_name, file) => { seen.file = file; return Promise.resolve({ ok: true as const }); },
      capturePaneScreen: () => { captureCalls += 1; return captureCalls === 1 ? Promise.resolve("first-screen") : blocked; },
    }), { pollMs: 10, onEmpty: () => { evicted += 1; } }));
    const first = makeSub();
    await broker.attach(first);
    const late = makeSub();
    const attachingLate = broker.attach(late);
    await vi.waitFor(() => { expect(captureCalls).toBe(2); }, { timeout: DELIVERY_WAIT_MS });
    broker.detach(first); // the only live viewer leaves while the late one is mid-seed
    releaseCapture();
    await attachingLate;
    expect(late.closed).toEqual([]);
    expect(broker.subscriberCount).toBe(1);
    expect(evicted).toBe(0);
    fs.appendFileSync(must(seen.file), "still-live");
    await vi.waitFor(() => { expect(late.received.join("")).toContain("still-live"); }, { timeout: DELIVERY_WAIT_MS });
  });

  it("registry: a session whose only viewer detached mid-open is evicted", async () => {
    const { tmux, seen, release } = heldOpen();
    const reg = new TerminalBrokerRegistry(tmux, { pollMs: 10 });
    const sub = makeSub();
    const attaching = reg.attach(mintSessionName("dev@rig"), sub);
    await vi.waitFor(() => { expect(seen.file).toBeTruthy(); }, { timeout: DELIVERY_WAIT_MS });
    must(reg.get(mintSessionName("dev@rig"))).detach(sub);
    release();
    const broker = await attaching;
    track(broker);
    await vi.waitFor(() => { expect(reg.size).toBe(0); }, { timeout: DELIVERY_WAIT_MS });
  });
});
