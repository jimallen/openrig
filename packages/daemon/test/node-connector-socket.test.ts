import { nodeDispatchBufferFiles } from "../src/adapters/node-dispatch-buffer-files.js";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dialConnectorSocket } from "../src/adapters/node-connector-socket.js";
import { DispatchBuffer } from "../src/domain/gateway/dispatch-buffer.js";
import { connectGateway } from "../src/domain/gateway/transport.js";
import { must } from "./helpers/must.js";

/**
 * workspaces-pocg.3 step 4: the node DialConnector hands the gateway text (a multi-byte character split across two chunks arrives whole), and the gateway's transport
 * always listens for the socket's error and close, so a connector that is down is reported, never an uncaught error. A short scratch folder keeps the unix path short.
 */
let dir: string;
let server: net.Server | undefined;

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "ncs-")); });
afterEach(async () => {
  await new Promise<void>((resolve) => { if (server) server.close(() => { resolve(); }); else resolve(); });
  server = undefined;
  for (const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, name));
  fs.rmdirSync(dir);
});

describe("dialConnectorSocket", () => {
  it("delivers text, joining a multi-byte character the connector sent in two chunks", async () => {
    const sock = path.join(dir, "c.sock");
    server = net.createServer((conn) => {
      const bytes = Buffer.from("é", "utf8");
      conn.write(bytes.subarray(0, 1));
      setTimeout(() => { conn.write(bytes.subarray(1)); }, 60);
    });
    await new Promise<void>((resolve) => { must(server).listen(sock, resolve); });
    const socket = dialConnectorSocket(sock);
    const chunks: unknown[] = [];
    socket.onError(() => undefined);
    socket.onText((chunk) => { chunks.push(chunk); });
    await new Promise((resolve) => setTimeout(resolve, 400));
    socket.close();
    expect(chunks.every((chunk) => typeof chunk === "string")).toBe(true);
    expect(chunks.join("")).toBe("é");
  });
});

describe("connectGateway over the node dial", () => {
  it("reports a connector that is not there through onError and onClose, and an absent onError is not an uncaught error", async () => {
    const buffer = new DispatchBuffer(dir, nodeDispatchBufferFiles);
    const errors: string[] = [];
    let closed = false;
    const reported = connectGateway({ socketPath: path.join(dir, "absent.sock"), dial: dialConnectorSocket, buffer, onError: (e) => errors.push(String((e as NodeJS.ErrnoException).code)), onClose: () => { closed = true; } });
    await new Promise((resolve) => setTimeout(resolve, 300));
    reported.close();
    expect(errors).toEqual(["ENOENT"]);
    expect(closed).toBe(true);
    // No onError given: the error listener is still attached, so this is not an uncaught 'error' event (which would fail the whole run).
    const silent = connectGateway({ socketPath: path.join(dir, "absent2.sock"), dial: dialConnectorSocket, buffer });
    await new Promise((resolve) => setTimeout(resolve, 300));
    silent.close();
  });
});

// workspaces-pocg.3 step 4a (verify-qa2 finding 2): close() must destroy the socket, not only end it. A peer that keeps its side open (allowHalfOpen) never ends back, so
// `end` alone leaves the local socket, and its event-loop reference, alive.
describe("dialConnectorSocket close()", () => {
  it("closes a socket whose peer holds its side open: the close is heard within a second", async () => {
    const sock = path.join(dir, "half.sock");
    const peers: net.Socket[] = [];
    server = net.createServer({ allowHalfOpen: true }, (conn) => { peers.push(conn); });
    await new Promise<void>((resolve) => { must(server).listen(sock, resolve); });
    const socket = dialConnectorSocket(sock);
    socket.onError(() => undefined);
    const closed: Promise<boolean> = new Promise((resolve) => { socket.onClose(() => { resolve(true); }); });
    await new Promise((resolve) => setTimeout(resolve, 100));   // connected
    socket.close();
    const heard = await Promise.race([closed, new Promise<boolean>((resolve) => setTimeout(() => { resolve(false); }, 1000))]);
    for (const peer of peers) peer.destroy();
    expect(heard).toBe(true);
  });
});
