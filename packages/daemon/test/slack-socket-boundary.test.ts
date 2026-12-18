import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const source = readFileSync(new URL("../src/domain/gateway/slack/socket-inbound.ts", import.meta.url), "utf8");
const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");

it("keeps WebSocket construction outside the Slack inbound domain core", () => {
  expect(source).not.toContain("globalThis.WebSocket");
});

it("keeps bare WebSocket construction outside the Slack inbound domain core (L554 M2)", () => {
  expect(source).not.toMatch(/\bnew\s+WebSocket\b/);
});

it("keeps the undici ping subscription and diagnostics payload outside the Slack inbound domain core (F203)", () => {
  expect(source).not.toContain("node:diagnostics_channel");
  expect(source).not.toContain("undici:websocket:ping");
  expect(source).not.toContain("diagnostics_channel");
  expect(source).not.toContain("PingChannel");
  expect(source).not.toMatch(/\bwebsocket\b/);
});

it("supplies the Node socket port explicitly at the daemon composition root", () => {
  expect(startup).toContain("const slackSocketPort = createNodeSlackSocketPort()");
  expect(startup).toContain("socket: slackSocketPort");
});
