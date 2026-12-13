// workspaces-xjvh: a key typed while Startup's first read of the daemon's rig list is in flight must not leave the person on Startup.
// Startup's automatic entry was switched off by ANY key (stdin and Startup's own key handler), so when the read answered Startup stayed
// open and the typed command was lost (found in workspaces-3xap). Only input that Startup itself acts on during that read (Help, Local
// reading) owns navigation.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { StartupController } from "../src/startup.js";

/** A controller whose first read answers when `answer` is called; `entered` counts the hand-overs to the ordinary views. */
function probing(): { startup: StartupController; answer: () => Promise<void>; entered: () => number } {
  let release: (response: Response) => void = () => undefined;
  const reading: Promise<Response> = new Promise((resolve) => { release = resolve; });
  let works = 0;
  const startup = new StartupController({
    client: new DaemonClient({ fetchImpl: () => reading }), home: "/fixture", probe: () => Promise.resolve('{"state":"up"}'),
    startDaemon: () => Promise.resolve(), onChange: () => undefined, onWork: () => { works += 1; },
    readLocal: () => Promise.resolve({ error: "fixture" }),
  });
  const refreshed = startup.refresh();
  return { startup, entered: () => works, answer: async () => { release(new Response("[]", { status: 200, headers: { "content-type": "application/json" } })); await refreshed; } };
}

describe("workspaces-xjvh: a key during Startup's first read", () => {
  it("control: with no key the read hands over to the ordinary views, once", async () => {
    const { startup, answer, entered } = probing();
    await answer();
    expect(startup.state.open).toBe(false);
    expect(entered()).toBe(1);
  });

  it.each(["x", "enter", "down", "p"])("a %j typed during the read still hands over when it answers", async (key) => {
    const { startup, answer, entered } = probing();
    await startup.key(key);
    await answer();
    expect(startup.state.open, "Startup left open by a key it had nothing to do").toBe(false);
    expect(entered()).toBe(1);
  });

  it.each(["?", "L", "l"])("%j, which Startup acts on, still owns navigation: it is not taken away when the read answers", async (key) => {
    const { startup, answer, entered } = probing();
    await startup.key(key);
    await answer();
    expect(startup.state.open).toBe(true);
    expect(entered()).toBe(0);
  });

  it("a key typed after the read has answered does not matter to the hand-over already made", async () => {
    const { startup, answer, entered } = probing();
    await answer();
    await startup.key("x");
    expect(entered()).toBe(1);
  });
  // verify-screen N2 (J5): only the FIRST read (page "probe") is the one an unrelated key may not cancel. After it answered "daemon down", the
  // page is "down": a key typed while a LATER read is in flight is the person acting, so that read does not hand over. (The start key itself
  // is counted before its read begins, so it cannot tell the two forms apart; the key has to land while the later read is busy.)
  it("a key typed during a later read, after the first answered daemon down, cancels the automatic hand-over", async () => {
    let reads = 0; let works = 0; let release: (response: Response) => void = () => undefined;
    const later: Promise<Response> = new Promise((resolve) => { release = resolve; });
    const startup = new StartupController({
      client: new DaemonClient({ fetchImpl: () => { reads += 1; return reads === 1 ? Promise.reject(new Error("daemon down")) : later; } }),
      home: "/fixture", probe: () => Promise.resolve(JSON.stringify({ state: "down", discovery: { header: { lastActivityAt: null }, foundOnHost: [], whereWorkStopped: [] } })),
      startDaemon: () => Promise.resolve(), onChange: () => undefined, onWork: () => { works += 1; }, readLocal: () => Promise.resolve({ error: "fixture" }),
    });
    await startup.refresh();
    expect(startup.state.page, "positive control: the first read answered daemon down").toBe("down");
    const again = startup.refresh();
    expect(startup.state.busy, "positive control: the later read is in flight").toBe(true);
    await startup.key("x");
    release(new Response("[]", { status: 200, headers: { "content-type": "application/json" } }));
    await again;
    expect(reads).toBe(2);
    expect(startup.state.open, "Startup stays open: the person acted during the later read").toBe(true);
    expect(works).toBe(0);
  });

  it("stdin input is not counted as interaction before Startup has seen it: the one decision is Startup.key's", () => {
    const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    const start = main.indexOf("function handleInput(");
    expect(start, "positive control: handleInput is in main.ts").toBeGreaterThan(0);
    const body = main.slice(start, main.indexOf("\n  }\n", start));
    expect(body.length, "positive control: the body was read").toBeGreaterThan(500);
    expect(body).not.toContain("interacted()");
  });
});
