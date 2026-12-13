import { describe, expect, it } from "vitest";
import { displayHostUrl, publicHostEntry, redactHostUrlInText } from "../src/domain/hosts/host-url-display.js";

describe("host URL display boundary", () => {
  it("preserves ordinary URL bytes and removes both username and password from display", () => {
    expect(displayHostUrl("HTTP://host.invalid:7433/path?x=1")).toBe("HTTP://host.invalid:7433/path?x=1");
    expect(displayHostUrl("https://alice:synthetic-secret@host.invalid:7433/path")).toBe("https://host.invalid:7433/path");
    expect(displayHostUrl("https://alice@host.invalid:7433/path")).toBe("https://host.invalid:7433/path");
  });

  it("removes a configured URL and a transport's echoed URL from error text", () => {
    const raw = "https://alice:synthetic-secret@host.invalid:7433";
    const text = `failed at ${raw}; redirected from http://other:other-secret@other.invalid/path`;
    const shown = redactHostUrlInText(text, raw);
    expect(shown).toContain("host.invalid:7433");
    expect(shown).toContain("other.invalid/path");
    expect(shown).not.toContain("alice");
    expect(shown).not.toContain("synthetic-secret");
    expect(shown).not.toContain("other-secret");
  });

  it("preserves one path separator and leaves ordinary URL text byte-identical", () => {
    const raw = "https://alice:synthetic-secret@host.invalid:7433";
    expect(redactHostUrlInText(`failed at ${raw}/api/ps`, raw)).toBe("failed at https://host.invalid:7433/api/ps");
    const plain = "failed at HTTPS://host.invalid:7433/api/ps?email=alice@example.com";
    expect(redactHostUrlInText(plain, "https://host.invalid:7433")).toBe(plain);
  });

  it("removes empty userinfo markers and credentials from WebSocket URL text", () => {
    expect(displayHostUrl("https://:@host.invalid:7433/path")).toBe("https://host.invalid:7433/path");
    expect(redactHostUrlInText("failed at wss://alice:synthetic-secret@host.invalid/socket", ""))
      .toBe("failed at wss://[redacted]@host.invalid/socket");
  });

  it("does not echo malformed host URL userinfo", () => {
    expect(displayHostUrl("alice:synthetic-secret@host.invalid")).toBe("[redacted host URL]");
    expect(redactHostUrlInText("failed at alice:synthetic-secret@host.invalid", "alice:synthetic-secret@host.invalid"))
      .toBe("failed at [redacted host URL]");
  });

  it("redacts a malformed URL that makes the parser throw", () => {
    expect(displayHostUrl("http://alice:synthetic-secret@[::1")).toBe("[redacted host URL]");
  });

  it("projects a registry host for every output while retaining the transport URL", () => {
    const host = { id: "edge", transport: "http" as const, url: "https://alice:synthetic-secret@host.invalid:7433/path" };
    expect(publicHostEntry(host)).toEqual({ id: "edge", transport: "http", url: "https://host.invalid:7433/path" });
    expect(host.url).toContain("synthetic-secret");
  });

  it("removes every userinfo segment when an error URL contains multiple at signs", () => {
    const shown = redactHostUrlInText("failed at https://alice:first-secret@second-secret@other.invalid/path", "https://host.invalid");
    expect(shown).toContain("other.invalid/path");
    expect(shown).not.toContain("first-secret");
    expect(shown).not.toContain("second-secret");
  });
});
