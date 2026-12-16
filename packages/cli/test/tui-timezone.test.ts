import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigStore } from "../src/config-store.js";
import { openSettingsStore } from "../../daemon/src/adapters/node-settings-file.js";
const dirs: string[] = [];
// workspaces-9z6: an unset ui.timezone is the host's zone, so these rows run as a host in Asia/Tokyo (not the old default, not UTC).
const HOST = "Asia/Tokyo";
const previousTz = process.env["TZ"];
beforeEach(() => { process.env["TZ"] = HOST; });
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true }); delete process.env["OPENRIG_UI_TIMEZONE"];
  if (previousTz === undefined) delete process.env["TZ"]; else process.env["TZ"] = previousTz;
});
describe("one persistent local-time preference", () => {
  it("round-trips CLI and daemon settings without changing unrelated keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "zone-")); dirs.push(dir); const file = join(dir, "config.json");
    writeFileSync(file, JSON.stringify({ host: { name: "kept" }, ui: { preview: { maxPins: 7 } } }));
    const cli = new ConfigStore(file); const daemon = openSettingsStore(file);
    expect(cli.get("ui.timezone")).toBe(HOST);
    cli.set("ui.timezone", "Europe/London");
    expect(new ConfigStore(file).get("ui.timezone")).toBe("Europe/London");
    expect(daemon.resolveOne("ui.timezone").value).toBe("Europe/London");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ host: { name: "kept" }, ui: { preview: { maxPins: 7 }, timezone: "Europe/London" } });
    process.env["OPENRIG_UI_TIMEZONE"] = "UTC";
    expect(cli.resolveWithSource("ui.timezone")).toMatchObject({ value: "UTC", source: "env" });
    delete process.env["OPENRIG_UI_TIMEZONE"]; daemon.reset("ui.timezone");
    expect(cli.get("ui.timezone")).toBe(HOST);
  });
  it("rejects malformed writes and warns on fallback from file and env on both surfaces", () => {
    const dir = mkdtempSync(join(tmpdir(), "zone-")); dirs.push(dir); const file = join(dir, "config.json");
    const cli = new ConfigStore(file); const daemon = openSettingsStore(file);
    for (const value of ["Mars/Olympus", "", "+02:00"]) {
      expect(() => { cli.set("ui.timezone", value); }).toThrow(/IANA/);
      expect(() => { daemon.set("ui.timezone", value); }).toThrow(/IANA/);
    }
    const warning = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    writeFileSync(file, JSON.stringify({ ui: { timezone: false } }));
    expect(cli.get("ui.timezone")).toBe(HOST);
    expect(daemon.resolveOne("ui.timezone").value).toBe(HOST);
    process.env["OPENRIG_UI_TIMEZONE"] = "Mars/Olympus";
    expect(cli.get("ui.timezone")).toBe(HOST);
    expect(daemon.resolveOne("ui.timezone").value).toBe(HOST);
    expect(warning.mock.calls.flat().join(" ")).toMatch(/ui.timezone rejected/);
    warning.mockRestore();
  });
  it("workspaces-9z6: an unset zone is the host's, on both surfaces, reported as the default", () => {
    const dir = mkdtempSync(join(tmpdir(), "zone-")); dirs.push(dir); const file = join(dir, "config.json");
    for (const zone of ["Asia/Tokyo", "Europe/Berlin"]) {
      process.env["TZ"] = zone;
      expect(new ConfigStore(file).resolveWithSource("ui.timezone")).toMatchObject({ value: zone, source: "default", defaultValue: zone });
      expect(openSettingsStore(file).resolveOne("ui.timezone")).toMatchObject({ value: zone, source: "default" });
    }
    process.env["TZ"] = "Mars/Olympus";
    expect(new ConfigStore(file).get("ui.timezone"), "a host with no usable zone reads UTC").toBe("UTC");
    expect(openSettingsStore(file).resolveOne("ui.timezone").value).toBe("UTC");
  });
  it("workspaces-9z6: no migration; a zone already in the file, Los Angeles included, is kept as set", () => {
    const dir = mkdtempSync(join(tmpdir(), "zone-")); dirs.push(dir); const file = join(dir, "config.json");
    writeFileSync(file, JSON.stringify({ ui: { timezone: "America/Los_Angeles" } }));
    expect(new ConfigStore(file).resolveWithSource("ui.timezone")).toMatchObject({ value: "America/Los_Angeles", source: "file" });
    expect(openSettingsStore(file).resolveOne("ui.timezone")).toMatchObject({ value: "America/Los_Angeles", source: "file" });
    new ConfigStore(file).set("host.name", "kept");
    expect(JSON.parse(readFileSync(file, "utf8")), "writing another key leaves it, and writes no default beside it")
      .toEqual({ ui: { timezone: "America/Los_Angeles" }, host: { name: "kept" } });
  });
});
