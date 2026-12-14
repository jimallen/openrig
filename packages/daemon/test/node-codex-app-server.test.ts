import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNodeCodexAppServer } from "../src/adapters/node-codex-app-server.js";
import type { AppServerEnd, AppServerRequest, AppServerResponse } from "../src/domain/provider/codex/codex-app-server-conversation.js";

/**
 * workspaces-pocg.3 step 4: the node CodexAppServerConversation frames the app-server's JSON lines, hands the script only responses to its own requests
 * (a numeric id and no `method`), ends a conversation that prints past its bound, and answers with the script's own result. The `codex` here is a stub
 * script in a scratch folder, found through the request's PATH.
 */
let scratch: string;

function stubCodex(body: string): void {
  const file = path.join(scratch, "codex");
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

function request(over: Partial<AppServerRequest> = {}): AppServerRequest {
  return { args: ["app-server"], env: { PATH: `${scratch}:/usr/bin:/bin` }, deadlineMs: 4_000, graceMs: 300, maxOutputBytes: 64 * 1024, ...over };
}

const reportEnd = (end: AppServerEnd): string => end.kind === "exited"
  ? `exited:${end.code === null ? "null" : String(end.code)}` : `ended:${end.kind}`;

beforeEach(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), "node-codex-app-server-")); });
afterEach(() => {
  vi.unstubAllEnvs();
  for (const name of fs.readdirSync(scratch)) fs.unlinkSync(path.join(scratch, name));
  fs.rmdirSync(scratch);
});

describe("createNodeCodexAppServer", () => {
  it("hands the script only the responses to its own requests: a notification and a server request (they carry a method) and a line that is not JSON are skipped", async () => {
    stubCodex(`printf '%s\\n' '{"method":"thread/started","params":{}}' 'not json' '{"id":7,"method":"approve","params":{}}' '{"id":1,"result":{"ok":true}}'; exec sleep 5`);
    const seen: AppServerResponse[] = [];
    const answer = await createNodeCodexAppServer().converse<string>(request(), {
      start: () => undefined,
      onResponse: (response) => { seen.push(response); return "done"; },
      onEnd: (end) => `ended:${end.kind}`,
    });
    expect(answer).toBe("done");
    expect(seen).toEqual([{ id: 1, result: { ok: true } }]);
  });

  it("inherits the current host environment only on request, with overrides winning", async () => {
    stubCodex(`printf '{"id":1,"result":{"value":"%s/%s"}}\n' "$ILU0_PARENT" "$ILU0_OVERRIDE"; exec sleep 5`);
    const read = async (inheritEnvironment: boolean) => createNodeCodexAppServer().converse<string>(request({ env: { PATH: `${scratch}:/usr/bin:/bin`, ILU0_OVERRIDE: "child" }, inheritEnvironment }), {
      start: () => undefined,
      onResponse: (response) => String((response.result as { value: string }).value),
      onEnd: (end) => `ended:${end.kind}`,
    });
    vi.stubEnv("ILU0_PARENT", "first"); vi.stubEnv("ILU0_OVERRIDE", "parent");
    expect(await read(true)).toBe("first/child");
    vi.stubEnv("ILU0_PARENT", "second");
    expect(await read(true)).toBe("second/child");
    expect(await read(false)).toBe("/child");
  });

  it("ends a conversation whose output passes the bound, with output_too_large", async () => {
    stubCodex(`head -c 200000 /dev/zero | tr '\\0' 'x'; exec sleep 5`);
    const ends: AppServerEnd[] = [];
    const answer = await createNodeCodexAppServer().converse<string>(request({ maxOutputBytes: 1_000 }), {
      start: () => undefined,
      onResponse: () => undefined,
      onEnd: (end) => { ends.push(end); return `ended:${end.kind}`; },
    });
    expect(answer).toBe("ended:output_too_large");
    expect(ends).toEqual([{ kind: "output_too_large" }]);
  });

  it("sends what the script's start and responses send, one JSON line each, and reports an exit before an answer", async () => {
    stubCodex(`read first; echo "$first" > '${path.join(scratch, "got")}'; exit 3`);
    const answer = await createNodeCodexAppServer().converse<string>(request(), {
      start: (send) => { send({ id: 1, method: "initialize", params: {} }); },
      onResponse: () => undefined,
      onEnd: reportEnd,
    });
    expect(answer).toBe("exited:3");
    expect(fs.readFileSync(path.join(scratch, "got"), "utf8").trim()).toBe('{"id":1,"method":"initialize","params":{}}');
  });

  it("reports a signal exit with a null exit code", async () => {
    stubCodex("kill -TERM $$");
    const answer = await createNodeCodexAppServer().converse<string>(request(), {
      start: () => undefined, onResponse: () => undefined, onEnd: reportEnd,
    });
    expect(answer).toBe("exited:null");
  });

  it("reports a missing codex as spawn_failed, cause not_installed (workspaces-ca02.6: the adapter maps ENOENT)", async () => {
    // PATH is the scratch folder alone: a real codex sits in /usr/bin on this machine, and this must not start it.
    const answer = await createNodeCodexAppServer().converse<AppServerEnd>(request({ env: { PATH: scratch } }), {
      start: () => undefined,
      onResponse: () => undefined,
      onEnd: (end) => end,
    });
    expect(answer).toMatchObject({ kind: "spawn_failed", cause: "not_installed" });
  });
});

// workspaces-pocg.3 step 4a (verify-qa2 finding 1): once the script has answered, a response the process still prints (it ignores TERM for a moment) never reaches it again.
describe("after the conversation is settled", () => {
  it("a later response from the still-running process is not handed to the script", async () => {
    // First response at once, a second 150 ms later, while the process group is still being stopped (TERM ignored, graceMs 600): the settled answer must stand.
    stubCodex(`trap "" TERM; printf '%s\\n' '{"id":1,"result":{}}'; sleep 0.15; printf '%s\\n' '{"id":2,"result":{}}'; sleep 3`);
    const seen: number[] = [];
    const answer = await createNodeCodexAppServer().converse<string>(request({ graceMs: 600 }), {
      start: () => undefined,
      onResponse: (response) => { seen.push(response.id); return "done"; },
      onEnd: (end) => `ended:${end.kind}`,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));   // the late line has had time to arrive while the group was being stopped
    expect(answer).toBe("done");
    expect(seen).toEqual([1]);
  });
});
