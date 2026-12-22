// workspaces-tafm: one real Pi agent turn, private. Pi's SDK runs its own agent loop and its own bash tool, with Pi's faux
// provider as the model: a temp agent dir, a temp workspace, an in-memory session and settings, no credentials, no network.
// The scripted model calls bash with a 1 s timeout on a command that does step 1, hands a 2 s job to its own session, then
// blocks; the second reply ends the turn. Prints one JSON line: the tool results the model received, and the files.
// argv: <Pi's node_modules root> <workspace dir> <agent dir> [extension file ...]
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [root, work, agentDir, ...extensions] = process.argv.slice(2);
if (root === undefined || work === undefined || agentDir === undefined) throw new Error("usage: pi-faux-killed-command.mjs <node_modules root> <workspace dir> <agent dir> [extension file ...]");
const agentEntry = join(root, "@earendil-works/pi-coding-agent/dist/index.js");
const searchPaths = createRequire(agentEntry).resolve.paths("@earendil-works/pi-ai") ?? [];
const aiEntry = searchPaths.map((dir) => join(dir, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
if (!aiEntry) throw new Error("Pi's pi-ai dependency was not found from the coding agent");
const ai = await import(pathToFileURL(aiEntry).href);
const pi = await import(pathToFileURL(agentEntry).href);

const command = [
  "echo did-step1 > step1; echo did-step1",
  `${JSON.stringify(process.execPath)} -e "require('node:child_process').spawn('/bin/sh', ['-c', 'sleep 2; echo done > handed-off'], { detached: true, stdio: 'ignore' }).unref()"`,
  "sleep 30",
].join("\n");

const faux = ai.createFauxCore({});
faux.setResponses([ai.fauxAssistantMessage(ai.fauxToolCall("bash", { command, timeout: 1 })), ai.fauxAssistantMessage("finished")]);
const modelRuntime = await pi.ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
modelRuntime.registerProvider("faux-tafm", { api: faux.api, apiKey: "faux", baseUrl: "http://faux.invalid", streamSimple: faux.streamSimple,
  models: [{ id: "faux-1", name: "faux", input: ["text"], reasoning: false, contextWindow: 100000, maxTokens: 1000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] });
const model = modelRuntime.getModel("faux-tafm", "faux-1");
if (!model) throw new Error("faux model not registered");
const resourceLoader = new pi.DefaultResourceLoader({ cwd: work, agentDir, additionalExtensionPaths: extensions });
await resourceLoader.reload();
const { session } = await pi.createAgentSession({ cwd: work, agentDir, modelRuntime, model, resourceLoader,
  sessionManager: pi.SessionManager.inMemory(), settingsManager: pi.SettingsManager.inMemory(), tools: ["bash"] });
/** @type {Array<{ isError: boolean, text: string }>} */
const results = [];
/** @typedef {{ type: string, text?: string }} ContentPart */
session.subscribe((/** @type {{ type: string, message?: { role?: string, isError?: boolean, content?: ContentPart[] } }} */ event) => {
  if (event.type === "message_end" && event.message?.role === "toolResult") {
    results.push({ isError: event.message.isError === true,
      text: (event.message.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("\n") });
  }
});
try {
  await session.prompt("run it");
} finally {
  session.dispose();
}
const handedOffWhenTheToolReturned = existsSync(join(work, "handed-off"));
await new Promise((r) => setTimeout(r, 3000));
console.log(JSON.stringify({ results, step1: existsSync(join(work, "step1")), handedOffWhenTheToolReturned,
  handedOffLater: existsSync(join(work, "handed-off")) }));
