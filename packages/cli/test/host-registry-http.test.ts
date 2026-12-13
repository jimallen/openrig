import { describe, it, expect } from "vitest";
import {
  validateHostRegistry,
  classifyHttpFailedStep,
  classifyHttpError,
  hostDisplayTarget,
  type HttpHostEntry,
} from "../src/host-registry.js";

describe("host-registry HTTP transport validation", () => {
  it("keeps userinfo out of a displayed host target while preserving ordinary URL text", () => {
    expect(hostDisplayTarget({ id: "h", transport: "http", url: "https://alice:synthetic-secret@host.invalid:7433/path" })).toBe("https://host.invalid:7433/path");
    expect(hostDisplayTarget({ id: "h", transport: "http", url: "http://host.invalid:7433/" })).toBe("http://host.invalid:7433/");
  });
  it("accepts an http entry by its URL alone", () => {
    const r = validateHostRegistry({
      hosts: [{ id: "host-b", transport: "http", url: "http://192.168.64.97:7433" }],
    }, "test.yaml");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.registry.hosts[0]!.transport).toBe("http");
      expect((r.registry.hosts[0] as HttpHostEntry).url).toBe("http://192.168.64.97:7433");
    }
  });

  // workspaces-06u5: an entry written before the change keeps loading; its bearer pointers (one, the other, or both — the old
  // "never both" rule went with them) are dropped, never resolved.
  it.each([
    { bearer_env: "HOST_B_TOKEN" },
    { bearer_file: "/tmp/token" },
    { bearer_env: "TOK", bearer_file: "/tmp/tok" },
  ])("an old entry with %o still loads, the pointer dropped", (legacy) => {
    const r = validateHostRegistry({
      hosts: [{ id: "host-b", transport: "http", url: "http://192.168.64.97:7433", ...legacy }],
    }, "test.yaml");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.registry.hosts[0]).toEqual({ id: "host-b", transport: "http", url: "http://192.168.64.97:7433" });
  });

  it("rejects http entry with empty url", () => {
    const r = validateHostRegistry({
      hosts: [{ id: "host-b", transport: "http", url: "" }],
    }, "test.yaml");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("url");
  });

  it("ssh entries still validate normally", () => {
    const r = validateHostRegistry({
      hosts: [{ id: "vm", transport: "ssh", target: "vm.local" }],
    }, "test.yaml");
    expect(r.ok).toBe(true);
  });

  it("mixed ssh + http hosts both validate", () => {
    const r = validateHostRegistry({
      hosts: [
        { id: "vm", transport: "ssh", target: "vm.local" },
        { id: "host-b", transport: "http", url: "http://192.168.64.97:7433" },
      ],
    }, "test.yaml");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.registry.hosts).toHaveLength(2);
  });
});

describe("classifyHttpFailedStep", () => {
  it("200 => none", () => expect(classifyHttpFailedStep(200)).toBe("none"));
  it("201 => none", () => expect(classifyHttpFailedStep(201)).toBe("none"));
  it("401 => permission-gate", () => expect(classifyHttpFailedStep(401)).toBe("permission-gate"));
  it("403 => permission-gate", () => expect(classifyHttpFailedStep(403)).toBe("permission-gate"));
  it("404 => remote-command-failed", () => expect(classifyHttpFailedStep(404)).toBe("remote-command-failed"));
  it("500 => remote-command-failed", () => expect(classifyHttpFailedStep(500)).toBe("remote-command-failed"));
  it("0 (connection error) => remote-daemon-unreachable", () => expect(classifyHttpFailedStep(0)).toBe("remote-daemon-unreachable"));
});

describe("classifyHttpError", () => {
  it("any error => remote-daemon-unreachable", () => {
    expect(classifyHttpError(new Error("ECONNREFUSED"))).toBe("remote-daemon-unreachable");
  });
});
