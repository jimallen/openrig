// workspaces-rpg53 (Jim, 2026-12-16: LSP off for review seats): a review member's agent profile carries a
// claude_settings_fragment that OpenRig merges into the seat's .claude/settings.local.json at projection, before the
// launch plans its LSP wrapper. That seat-local layer is the last in the wrapper's settings precedence (and Claude's
// own: local over user), so with it the seat gets no wrapper and Claude has both LSP plugins disabled; without it the
// wrapper is built as before. Proof boundary: the wrapper plan and the settings Claude reads, not a running Claude.
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeClaudeLspWrapperFsOps, prepareClaudeSeatLspWrapper } from "../src/adapters/claude-lsp-wrapper.js";

/** The agents repo's runtime/claude-lsp-off.fragment.json (agents commit of workspaces-rpg53), byte for byte. */
const LSP_OFF_FRAGMENT = { enabledPlugins: { "typescript-lsp@claude-plugins-official": false, "pyright-lsp@claude-plugins-official": false } };
const TS = "typescript-lsp@claude-plugins-official";
const PY = "pyright-lsp@claude-plugins-official";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

/** A run dir with one seat, and a Claude home whose user settings enable the TS and Python LSP plugins (as Jim's do). */
function fixture(seatLocal: Record<string, unknown> | null): { seatCwd: string; claudeConfigDir: string; lspWrapperRoot: string } {
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "rpg53-lsp-off-"));
  roots.push(root);
  const seatCwd = nodePath.join(root, "repo", ".workspaces", "verify-sec");
  const claudeConfigDir = nodePath.join(root, "claude-home");
  const marketplace = nodePath.join(claudeConfigDir, "plugins", "marketplaces", "claude-plugins-official");
  fs.mkdirSync(seatCwd, { recursive: true });
  fs.mkdirSync(nodePath.join(marketplace, ".claude-plugin"), { recursive: true });
  for (const name of ["typescript-lsp", "pyright-lsp"]) fs.mkdirSync(nodePath.join(marketplace, "plugins", name, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(nodePath.join(claudeConfigDir, "settings.json"), JSON.stringify({ enabledPlugins: { [TS]: true, [PY]: true } }));
  fs.writeFileSync(nodePath.join(claudeConfigDir, "plugins", "known_marketplaces.json"), JSON.stringify({
    "claude-plugins-official": { source: { source: "github", repo: "anthropics/claude-plugins-official" }, installLocation: marketplace },
  }));
  fs.writeFileSync(nodePath.join(marketplace, ".claude-plugin", "marketplace.json"), JSON.stringify({
    name: "claude-plugins-official",
    plugins: [
      { name: "typescript-lsp", source: "./plugins/typescript-lsp", lspServers: { typescript: { command: "typescript-language-server", args: ["--stdio"], extensionToLanguage: { ".ts": "typescript" } } } },
      { name: "pyright-lsp", source: "./plugins/pyright-lsp", lspServers: { pyright: { command: "pyright-langserver", args: ["--stdio"], extensionToLanguage: { ".py": "python" } } } },
    ],
  }));
  if (seatLocal !== null) {
    fs.mkdirSync(nodePath.join(seatCwd, ".claude"), { recursive: true });
    fs.writeFileSync(nodePath.join(seatCwd, ".claude", "settings.local.json"), JSON.stringify(seatLocal, null, 2));
  }
  return { seatCwd, claudeConfigDir, lspWrapperRoot: nodePath.join(root, "openrig-state", "claude-lsp") };
}

function plan(f: ReturnType<typeof fixture>) {
  return prepareClaudeSeatLspWrapper({ cwd: f.seatCwd, sessionName: "verify-sec@openrig", lspWrapperRoot: f.lspWrapperRoot, claudeConfigDir: f.claudeConfigDir, fsOps: nodeClaudeLspWrapperFsOps() });
}

describe("rpg53: a seat's no-lsp profile turns its TS and Python language servers off; other seats keep theirs", () => {
  it("control: a seat without the fragment still gets the wrapper serving both languages", () => {
    const out = plan(fixture({ statusLine: { type: "command", command: "x" } }));
    expect(out.active).toBe(true);
    if (!out.active) throw new Error("not reached: asserted above");
    expect([...out.disabledPluginIds].sort()).toEqual([PY, TS]);
  });

  it("a seat whose settings.local.json carries the fragment (merged beside OpenRig's own keys) gets no wrapper", () => {
    const merged = { statusLine: { type: "command", command: "x" }, ...LSP_OFF_FRAGMENT };
    const f = fixture(merged);
    expect(plan(f)).toEqual({ active: false });
    expect(fs.existsSync(f.lspWrapperRoot), "no wrapper plugin is written").toBe(false);
  });

  it("turning off only one language keeps the wrapper for the other", () => {
    const out = plan(fixture({ enabledPlugins: { [TS]: false } }));
    expect(out.active).toBe(true);
    if (!out.active) throw new Error("not reached: asserted above");
    expect(out.disabledPluginIds).toEqual([PY]);
  });
});
