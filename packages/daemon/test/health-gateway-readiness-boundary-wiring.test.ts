import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function source(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

describe("Gateway owns the human readiness credential boundary", () => {
  it("keeps Slack configuration and secret resolution out of Health and the readiness route", () => {
    const health = source("../src/domain/health/health-context.ts");
    const route = source("../src/routes/gateway.ts");
    expect(health).not.toContain('"../gateway/slack/config.js"');
    expect(health).not.toContain('"../gateway/slack/secrets.js"');
    expect(health).not.toContain("SLACK_BOT_TOKEN");
    expect(route).not.toContain('"../domain/gateway/slack/secrets.js"');
    expect(route).not.toContain("SLACK_BOT_TOKEN");
  });
});
