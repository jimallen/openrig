// workspaces-6lw1: a stub Claude seat for the last hop on a real core. It paints Claude's composer with the given text, faint (as Claude
// draws its suggestion) or plain (as typed text shows), reports itself at rest by OSC 7501, and appends every byte it is sent to a file.
// It runs no model and never answers. Argv: <faint|plain> <composer text> <record file>.
import { appendFileSync, writeFileSync } from "node:fs";
const [mode, text, record] = process.argv.slice(2);
if (record === undefined) throw new Error("usage: stub-claude-composer.mjs <faint|plain> <composer text> <record file>");
writeFileSync(record, "");
const rule = "─".repeat(40);
const shown = mode === "faint" ? `\u001b[2m${text}\u001b[0m` : text;
process.stdout.write(`earlier output\r\n${rule}\r\n❯\u00a0${shown}\r\n${rule}\r\n  ? for shortcuts\r\n`);
process.stdout.write("\u001b]7501;state=idle:app=claude-code\u001b\\");
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on("data", (bytes) => appendFileSync(record, bytes));
setInterval(() => {}, 60_000);
