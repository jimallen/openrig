import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const FIXTURE = resolve("test/fixtures/pi-faux-killed-command.mjs");

describe("the faux Pi fixture resolves the coding agent's AI dependency", () => {
  it.each(["flat", "nested"])("loads a %s installation", (layout) => {
    const root = mkdtempSync(join(tmpdir(), "qn3v-pi-layout-"));
    try {
      const modules = join(root, "node_modules");
      const agent = join(modules, "@earendil-works", "pi-coding-agent");
      const ai = join(layout === "nested" ? join(agent, "node_modules") : modules, "@earendil-works", "pi-ai");
      for (const dir of [agent, ai]) {
        mkdirSync(join(dir, "dist"), { recursive: true });
        writeFileSync(join(dir, "package.json"), '{"type":"module"}');
      }
      writeFileSync(join(ai, "dist", "index.js"), `
        export const createFauxCore = () => ({ api: 'faux', streamSimple() {}, setResponses() {} });
        export const fauxAssistantMessage = x => x;
        export const fauxToolCall = (...x) => x;
      `);
      writeFileSync(join(agent, "dist", "index.js"), `
        export const ModelRuntime = { create: async () => ({ registerProvider() {}, getModel: () => ({}) }) };
        export class DefaultResourceLoader { async reload() {} }
        export const SessionManager = { inMemory: () => ({}) };
        export const SettingsManager = { inMemory: () => ({}) };
        export const createAgentSession = async () => ({ session: { subscribe() {}, async prompt() {}, dispose() {} } });
      `);
      const result = spawnSync(process.execPath, [FIXTURE, modules, root, root], { encoding: "utf8", timeout: 15_000 });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toMatchObject({ results: [], step1: false });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 20_000);

  it("prefers the nested pi-ai copy over a flat copy when both exist", () => {
    const root = mkdtempSync(join(tmpdir(), "qn3v-pi-layout-both-"));
    try {
      const modules = join(root, "node_modules");
      const agent = join(modules, "@earendil-works", "pi-coding-agent");
      const nestedAi = join(agent, "node_modules", "@earendil-works", "pi-ai");
      const flatAi = join(modules, "@earendil-works", "pi-ai");
      for (const dir of [agent, nestedAi, flatAi]) {
        mkdirSync(join(dir, "dist"), { recursive: true });
        writeFileSync(join(dir, "package.json"), '{"type":"module"}');
      }
      writeFileSync(join(nestedAi, "dist", "index.js"), `
        export const createFauxCore = () => ({ api: 'faux', streamSimple() {}, setResponses() {} });
        export const fauxAssistantMessage = x => x;
        export const fauxToolCall = (...x) => x;
      `);
      writeFileSync(join(flatAi, "dist", "index.js"), `
        throw new Error("resolved flat pi-ai copy instead of nearest nested copy");
      `);
      writeFileSync(join(agent, "dist", "index.js"), `
        export const ModelRuntime = { create: async () => ({ registerProvider() {}, getModel: () => ({}) }) };
        export class DefaultResourceLoader { async reload() {} }
        export const SessionManager = { inMemory: () => ({}) };
        export const SettingsManager = { inMemory: () => ({}) };
        export const createAgentSession = async () => ({ session: { subscribe() {}, async prompt() {}, dispose() {} } });
      `);
      const result = spawnSync(process.execPath, [FIXTURE, modules, root, root], { encoding: "utf8", timeout: 15_000 });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toMatchObject({ results: [], step1: false });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 20_000);
});
