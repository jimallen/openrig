import { expect, it } from "vitest";
import { createTuiSessionStop, stopTuiSession } from "../src/session-stop.js";

it("stops live work and restores the terminal before reporting a refusal and exiting", async () => {
  const events: string[] = [];
  await stopTuiSession({
    stopLive: () => { events.push("live-close"); },
    stopDrawing: () => { events.push("drawing-close"); },
    restoreTerminal: () => { events.push("terminal-restore"); },
    closeSocket: () => { events.push("socket-close");  return Promise.resolve(); },
    closeEvents: () => { events.push("events-close"); },
    writeHint: hint => { events.push(`hint:${hint}`); },
    exit: code => { events.push(`exit:${String(code)}`); },
  }, 1, "Connect first.");
  expect(events).toEqual(["drawing-close", "live-close", "terminal-restore", "socket-close", "events-close", "hint:Connect first.", "exit:1"]);
});

it("stops and reports once when two refusals arrive concurrently", async () => {
  const events: string[] = [];
  const stop = createTuiSessionStop({
    stopDrawing: () => { events.push("drawing"); },
    stopLive: () => { events.push("live"); },
    restoreTerminal: () => { events.push("terminal"); },
    closeSocket: () => { events.push("socket");  return Promise.resolve(); },
    closeEvents: () => { events.push("events"); },
    writeHint: hint => { events.push(`hint:${hint}`); },
    exit: code => { events.push(`exit:${String(code)}`); },
  });
  await Promise.all([stop(1, "First hint."), stop(1, "Second hint.")]);
  expect(events).toEqual(["drawing", "live", "terminal", "socket", "events", "hint:First hint.", "exit:1"]);
});
