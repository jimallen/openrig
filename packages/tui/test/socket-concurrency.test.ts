import { expect, it } from "vitest";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value == null) throw new Error(`Expected ${label} to be defined`);
  return value;
}

async function line(child: ChildProcessWithoutNullStreams): Promise<string> {
  return new Promise((resolve, reject) => {
    const onData = (data: Buffer) => { cleanup(); resolve(data.toString().trim()); };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => { cleanup(); reject(new Error(`launcher exited before reply: ${String(code ?? signal)}`)); };
    const cleanup = () => { child.stdout.off("data", onData); child.off("exit", onExit); };
    child.stdout.once("data", onData);
    child.once("exit", onExit);
    child.once("error", reject);
  });
}

async function stop(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed: Promise<void> = new Promise((resolve) => child.once("close", () => { resolve(); }));
  child.kill("SIGKILL");
  await closed;
}

async function query(socketPath: string): Promise<string> {
  const client = net.createConnection(socketPath);
  client.setEncoding("utf8");
  try {
    return await new Promise((resolve, reject) => {
      let text = "";
      client.once("error", reject);
      client.once("connect", () => client.write("state\n"));
      client.on("data", (chunk) => {
        text += chunk.toString("utf8");
        if (text.includes("\n")) resolve((JSON.parse(text) as { instanceId: string }).instanceId);
      });
    });
  } finally { client.destroy(); }
}

it("two processes recovering one stale socket cannot unlink a live replacement", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opr-race-"));
  const socketPath = path.join(root, "control.sock");
  const source = fileURLToPath(new URL("../dist/socket-server.js", import.meta.url));
  const state = fileURLToPath(new URL("../dist/state.js", import.meta.url));
  const launched: ChildProcessWithoutNullStreams[] = [];
  const child = (script: string) => {
    const process = spawn(globalThis.process.execPath, ["--input-type=module", "-e", script], { stdio: ["pipe", "pipe", "pipe"] });
    launched.push(process);
    return process;
  };
  const launcher = (name: string, pause: boolean) => child(`
    import fs from "node:fs";
    import { createControlSocket } from ${JSON.stringify(pathToFileURL(source).href)};
    import { createViewState } from ${JSON.stringify(pathToFileURL(state).href)};
    const socketPath = ${JSON.stringify(socketPath)};
    const originalStat = fs.lstatSync;
    let observations = 0;
    fs.lstatSync = function(target, ...args) {
      const result = originalStat.call(fs, target, ...args);
      if (target === socketPath && ++observations === 2 && ${String(pause)}) {
        // Pause after a genuine inode observation; another OS process can run.
        process.stdout.write("checked\\n");
        fs.readSync(0, Buffer.alloc(1), 0, 1, null);
      }
      return result;
    };
    try {
      await createControlSocket({ socketPath, view: createViewState({ instanceId: ${JSON.stringify(name)} }) });
      process.stdout.write("ready\\n");
    } catch (error) {
      process.stdout.write("refused:" + error.code + "\\n");
    }
  `);
  try {
    const stale = child(`import net from "node:net"; net.createServer().listen(${JSON.stringify(socketPath)}, () => console.log("ready"));`);
    expect(await line(stale)).toBe("ready");
    await stop(stale);
    expect(fs.lstatSync(socketPath).isSocket()).toBe(true);

    const first = launcher("first", true);
    expect(await line(first)).toBe("checked");
    const second = launcher("second", false);
    const secondOutcome = await line(second);
    const reachableBeforeRelease = secondOutcome === "ready" ? await query(socketPath) : undefined;
    const firstOutcome = line(first);
    first.stdin.write("\n");
    expect(await firstOutcome).toBe("ready");
    const reachableAfterRelease = await query(socketPath);

    expect({ secondOutcome, reachableBeforeRelease, reachableAfterRelease }).toEqual({
      secondOutcome: "refused:EADDRINUSE",
      reachableBeforeRelease: undefined,
      reachableAfterRelease: "first",
    });
  } finally {
    await Promise.all(launched.map(stop));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 10_000);


it("two standalone TUIs stay usable and expose the second control path without replacing the first", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opr-multi-"));
  const entry = fileURLToPath(new URL("../dist/main.js", import.meta.url));
  const launched: ChildProcessWithoutNullStreams[] = [];
  const outputs: Map<ChildProcessWithoutNullStreams, string> = new Map();
  const launch = () => {
    const child = spawn(process.execPath, [entry, "--demo"], {
      env: { ...process.env, OPENRIG_HOME: root, OPENRIG_TUI_SOCKET: "", NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    launched.push(child); outputs.set(child, "");
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (data: Buffer) => outputs.set(child, (outputs.get(child) ?? "") + data.toString()));
    return child;
  };
  const waitFor = async (child: ChildProcessWithoutNullStreams, predicate: () => boolean) => {
    const bound = waitBound(5000);
    while (!predicate()) {
      if (child.exitCode !== null || child.signalCode !== null || bound.expired()) {
        throw waitTimedOut(`Standalone TUI did not become usable: ${outputs.get(child) ?? ""}`, bound);
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  try {
    const socketPath = path.join(root, "run", "tui-tui-1.sock");
    const first = launch();
    await waitFor(first, () => fs.existsSync(socketPath));
    const original = fs.lstatSync(socketPath);
    const second = launch();
    let alternate: string | undefined;
    await waitFor(second, () => {
      alternate = fs.readdirSync(path.dirname(socketPath)).find(name => name.endsWith(".sock") && name !== path.basename(socketPath));
      return !!alternate;
    });
    const secondPath = path.join(root, "run", must(alternate, "alternate socket"));
    await waitFor(second, () => (outputs.get(second) ?? "").includes(`socket: [copy] ${secondPath}`));
    expect(second.exitCode).toBeNull();
    expect(fs.lstatSync(socketPath).ino).toBe(original.ino);
    expect(await query(socketPath)).toBe("tui-1");
    expect(await query(secondPath)).toBe("tui-1");
    // Send a genuine SGR mouse click on the status copy label through stdin.
    second.stdin.write("\x1b[<0;10;32M");
    await waitFor(second, () => (outputs.get(second) ?? "").includes(`\r\nControl socket\r\n\r\n${secondPath}\r\n`));
    second.stdin.write("\n");
    await stop(second);
    expect(await query(socketPath)).toBe("tui-1");
  } finally {
    await Promise.all(launched.map(stop));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15000 * MAX_LOAD_SCALE);   // its waits stretch up to MAX_LOAD_SCALE under load (workspaces-0w6)


it.each([false, true])("recovers after a killed reservation owner without removing a concurrent replacement (delayed=$delayed)", async (delayed) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opr-killed-"));
  const socketPath = path.join(root, "control.sock");
  const source = fileURLToPath(new URL("../dist/socket-server.js", import.meta.url));
  const state = fileURLToPath(new URL("../dist/state.js", import.meta.url));
  const launched: ChildProcessWithoutNullStreams[] = [];
  const child = (script: string) => {
    const result = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["pipe", "pipe", "pipe"] });
    launched.push(result);
    return result;
  };
  const launcher = (name: string, pause: boolean, delayLockRead = false) => child(`
    import fs from "node:fs";
    import { createControlSocket } from ${JSON.stringify(pathToFileURL(source).href)};
    import { createViewState } from ${JSON.stringify(pathToFileURL(state).href)};
    const socketPath = ${JSON.stringify(socketPath)};
    const originalStat = fs.lstatSync;
    const originalRead = fs.readFileSync;
    fs.readFileSync = function(target, ...args) {
      const result = originalRead.call(fs, target, ...args);
      if (target === socketPath + ".recovery.lock" && ${String(delayLockRead)}) {
        process.stdout.write("observed\\n");
        fs.readSync(0, Buffer.alloc(1), 0, 1, null);
      }
      return result;
    };
    let observations = 0;
    fs.lstatSync = function(target, ...args) {
      const result = originalStat.call(fs, target, ...args);
      if (target === socketPath && ++observations === 2 && ${String(pause)}) {
        process.stdout.write("checked\\n");
        fs.readSync(0, Buffer.alloc(1), 0, 1, null);
      }
      return result;
    };
    try {
      await createControlSocket({ socketPath, view: createViewState({ instanceId: ${JSON.stringify(name)} }) });
      process.stdout.write("ready\\n");
    } catch (error) {
      process.stdout.write("refused:" + error.code + "\\n");
    }
  `);
  try {
    const stale = child(`import net from "node:net"; net.createServer().listen(${JSON.stringify(socketPath)}, () => console.log("ready"));`);
    expect(await line(stale)).toBe("ready");
    await stop(stale);
    expect(fs.lstatSync(socketPath).isSocket()).toBe(true);
    const owner = launcher("killed-owner", true);
    expect(await line(owner)).toBe("checked");
    expect(fs.existsSync(`${socketPath}.recovery.lock`)).toBe(true);
    expect(Number(fs.readFileSync(`${socketPath}.recovery.lock`, "utf8").trim())).toBe(owner.pid);
    await stop(owner);
    const survivor = launcher("survivor", false, delayed);
    if (delayed) {
      expect(await line(survivor)).toBe("observed");
      const winner = launcher("winner", false);
      expect(await line(winner)).toBe("ready");
      const replacement = fs.lstatSync(socketPath);
      const outcome = line(survivor);
      survivor.stdin.write("\n");
      expect(await outcome).toBe("refused:EADDRINUSE");
      expect(await query(socketPath)).toBe("winner");
      expect(fs.lstatSync(socketPath).ino).toBe(replacement.ino);
    } else {
      expect(await line(survivor)).toBe("ready");
      expect(await query(socketPath)).toBe("survivor");
    }
    expect(fs.existsSync(`${socketPath}.recovery.lock`)).toBe(false);
  } finally {
    await Promise.all(launched.map(stop));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 10_000);


it("recovers after a process is killed while reclaiming an abandoned reservation", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opr-reclaimer-"));
  const socketPath = path.join(root, "control.sock");
  const source = fileURLToPath(new URL("../dist/socket-server.js", import.meta.url));
  const state = fileURLToPath(new URL("../dist/state.js", import.meta.url));
  const launched: ChildProcessWithoutNullStreams[] = [];
  const child = (script: string) => {
    const result = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["pipe", "pipe", "pipe"] });
    launched.push(result);
    return result;
  };
  const launcher = (name: string, pauseAt: "socket" | "claim" | "none") => child(`
    import fs from "node:fs";
    import path from "node:path";
    import { createControlSocket } from ${JSON.stringify(pathToFileURL(source).href)};
    import { createViewState } from ${JSON.stringify(pathToFileURL(state).href)};
    const socketPath = ${JSON.stringify(socketPath)};
    const pause = (message) => {
      process.stdout.write(message + "\\n");
      fs.readSync(0, Buffer.alloc(1), 0, 1, null);
    };
    const originalStat = fs.lstatSync;
    let observations = 0;
    fs.lstatSync = function(target, ...args) {
      const result = originalStat.call(fs, target, ...args);
      if (target === socketPath && ++observations === 2 && ${JSON.stringify(pauseAt)} === "socket") pause("checked");
      return result;
    };
    const originalLink = fs.linkSync;
    fs.linkSync = function(source, target) {
      const result = originalLink.call(fs, source, target);
      if (path.basename(target).startsWith(".tui-reclaim-") && ${JSON.stringify(pauseAt)} === "claim") pause("claimed");
      return result;
    };
    try {
      await createControlSocket({ socketPath, view: createViewState({ instanceId: ${JSON.stringify(name)} }) });
      process.stdout.write("ready\\n");
    } catch (error) {
      process.stdout.write("refused:" + error.code + "\\n");
    }
  `);
  try {
    const stale = child(`import net from "node:net"; net.createServer().listen(${JSON.stringify(socketPath)}, () => console.log("ready"));`);
    expect(await line(stale)).toBe("ready");
    await stop(stale);
    const owner = launcher("owner", "socket");
    expect(await line(owner)).toBe("checked");
    await stop(owner);
    const reclaimer = launcher("reclaimer", "claim");
    expect(await line(reclaimer)).toBe("claimed");
    const claim = must(fs.readdirSync(root).find(name => name.startsWith(".tui-reclaim-") && name.endsWith(".lock")), "reclaim lock");
    expect(Number(fs.readFileSync(path.join(root, claim), "utf8").trim())).toBe(reclaimer.pid);
    await stop(reclaimer);
    const survivor = launcher("survivor", "none");
    expect(await line(survivor)).toBe("ready");
    expect(await query(socketPath)).toBe("survivor");
    expect(fs.readdirSync(root).filter(name => name.endsWith(".lock"))).toEqual([]);
  } finally {
    await Promise.all(launched.map(stop));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 10_000);
