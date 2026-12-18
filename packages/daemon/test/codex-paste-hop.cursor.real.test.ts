// @gate-subprocess-targets: packages/daemon/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs, packages/daemon/test/helpers/stub-codex-tui.cjs
// workspaces-12nr unit B, on a real private core and the stub Codex TUI: with the cursor a core reports in its read (herdr-core oxvt),
// a draft that reads exactly like the placeholder is held, not pasted onto (the 09uy residual). Runs only where the hc on PATH reports
// that cursor; on hc 0.1.22 it is NOT RUN, and codex-paste-hop.real.test.ts covers the text-only path there.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CodexPasteHop } from "../src/adapters/codex-paste-hop.js";
import { hcTerminalName, SEAT_LABEL } from "../src/adapters/hc-host.js";
import { HcAttach } from "../src/adapters/hc-attach.js";
import { resolveHcSocket, type HcTerminal } from "../src/adapters/hc-client.js";
import { HcInput } from "../src/adapters/hc-input.js";
import { hcHopInput } from "../src/adapters/seat-hops.js";
import { messageId, type SeatMessage } from "../src/domain/seat-messaging/ports.js";
import { HC, PrivateCore, waitUntil } from "./helpers/hc-private-core.js";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";

/** Does the hc on PATH report a cursor in terminal.read? Asked of a throwaway private core: its own schema (rpc.discover) says. */
async function coreReportsCursor(): Promise<boolean> {
  if (HC === "") return false;
  const probe = new PrivateCore();
  try {
    probe.start();
    return JSON.stringify(await probe.client.call("rpc.discover", {})).includes("ReadCursor");
  } finally {
    probe.stop();
  }
}
const CURSOR = await coreReportsCursor();

const TUI = fileURLToPath(new URL("./helpers/stub-codex-tui.cjs", import.meta.url));
const RELAY = fileURLToPath(new URL("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs", import.meta.url));
const PLACEHOLDER = "Ask Codex to do anything";
const marker = (id: string) => `[openrig-msg ${id}:0123456789abcdef0123]`;
/** The prompt text of a rollout record the stub wrote. */
const promptText = (record: string) => must((JSON.parse(record) as { payload: { content: { text: string }[] } }).payload.content[0]).text;

describe.skipIf(!CURSOR)("the Codex hop reads the cursor on a real core (a core that reports one)", () => {
  const core = new PrivateCore();
  let home: string;
  let input: HcInput;
  let hop: CodexPasteHop;
  let serial = 0;

  beforeAll(() => {
    core.start();
    home = mkdtempSync(join(tmpdir(), "codex-cursor-"));
    input = new HcInput(core.client, new HcAttach(resolveHcSocket(core.env, core.env["HOME"])));
    hop = new CodexPasteHop(core.client, hcHopInput(input));
  });
  afterAll(() => {
    core.stop();
    rmSync(home, { recursive: true, force: true });
  });

  async function seat(): Promise<{ name: string; prompts: () => string[] }> {
    serial += 1;
    const name = `cur${String(serial)}@rig`;
    const rollout = join(home, `rollout-${String(serial)}.jsonl`);
    await core.client.call("terminal.run", {
      argv: [process.execPath, TUI], name: hcTerminalName(name), labels: { [SEAT_LABEL]: name }, cwd: home, no_parent: true, no_notify: true, outlive_parent: true,
      env: { STUB_RELAY: RELAY, STUB_ROLLOUT: rollout, STUB_START: "idle", OPENRIG_HOME: home, OPENRIG_SESSION_NAME: name, OPENRIG_NODE_ID: "n", OPENRIG_RUNTIME: "codex" },
    });
    await waitUntil(() => core.client.call<HcTerminal>("terminal.get", { terminal: hcTerminalName(name) }), (t) => t.status?.state === "idle", "stub ready");
    await waitUntil(() => read(name), (r) => r.text.includes(PLACEHOLDER), "stub painted");
    return { name, prompts: () => existsSync(rollout) ? readFileSync(rollout, "utf8").trim().split("\n") : [] };
  }
  const read = (name: string) => core.client.call<{ text: string; cursor?: { line: number; col: number } }>(
    "terminal.read", { terminal: hcTerminalName(name), lines: 200 });
  const attempt = (name: string, id: string, body: string) => hop.attempt({ ids: [messageId(id)], seat: name, body, messageClass: "content", lane: 2 } satisfies SeatMessage);

  it("a draft that reads exactly like the placeholder is held as a draft, and nothing is typed", async () => {
    const s = await seat();
    await input.sendText(s.name, PLACEHOLDER, undefined, { bracketed: false });
    // The screen reads as it did when empty: only the cursor shows the draft is there.
    const typed = await waitUntil(() => read(s.name), (r) => r.cursor?.col === 2 + PLACEHOLDER.length, "the cursor after the draft");
    await expect(attempt(s.name, "a", `one\n${marker("a")}`)).resolves.toEqual({ kind: "paused", reason: "draft" });
    await new Promise((r) => setTimeout(r, 300));
    expect(s.prompts()).toEqual([]);
    expect(await read(s.name)).toEqual(typed);
  }, 40_000 * MAX_LOAD_SCALE);

  it("an empty composer, cursor at the text's start, is pasted: one prompt", async () => {
    const s = await seat();
    expect((await read(s.name)).cursor).toMatchObject({ col: 2 });
    const body = `one\n${marker("b")}`;
    await expect(attempt(s.name, "b", body)).resolves.toEqual({ kind: "sent" });
    await waitUntil(() => Promise.resolve(s.prompts().length), (n) => n === 1, "one rollout record");
    expect(promptText(must(s.prompts()[0]))).toBe(body);
  }, 40_000 * MAX_LOAD_SCALE);

  it("a staged copy with a blank line, cursor after its marker, gets Enter only: one prompt", async () => {
    const s = await seat();
    const body = `one\n\n${marker("c")}`;
    await input.sendText(s.name, body);
    await waitUntil(() => read(s.name), (r) => r.text.includes(marker("c")) && r.cursor !== undefined, "staged");
    await expect(attempt(s.name, "c", body)).resolves.toEqual({ kind: "sent" });
    await waitUntil(() => Promise.resolve(s.prompts().length), (n) => n === 1, "one rollout record");
    expect(promptText(must(s.prompts()[0]))).toBe(body);
  }, 40_000 * MAX_LOAD_SCALE);
});
