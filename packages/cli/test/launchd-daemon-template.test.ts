import { describe, expect, it } from "vitest";
import { renderLaunchdDaemonPlist } from "../src/launchd-daemon-template.js";
import { launchdDaemonLabel } from "../src/launchd-daemon-route.js";

describe("launchd daemon template", () => {
  const input = { home: "/private/openrig & data", userHome: "/private/user", node: "/private/node", rig: "/private/rig", user: "fixture", shell: "/bin/zsh", path: "/usr/bin:/bin" };
  it("renders a per-home job that watches the foreground supervisor and throttles crashes", () => {
    const result = renderLaunchdDaemonPlist(input);
    expect(result.label).toBe(launchdDaemonLabel(input.home));
    expect(result.plist).toContain("<key>SuccessfulExit</key><false/>");
    expect(result.plist).toContain("<key>ThrottleInterval</key><integer>30</integer>");
    expect(result.plist).toContain("<string>--supervised</string>");
    expect(result.plist).toContain("/private/openrig &amp; data");
    expect(result.plist).not.toContain("AbandonProcessGroup");
  });
  it("refuses relative program paths and XML control characters", () => {
    expect(() => renderLaunchdDaemonPlist({ ...input, rig: "relative" })).toThrow();
    expect(() => renderLaunchdDaemonPlist({ ...input, user: "bad\u0001name" })).toThrow();
  });
});
