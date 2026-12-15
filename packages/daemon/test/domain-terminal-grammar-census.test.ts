// workspaces-19wdz (43k2 G20, F506 + F521): a positional census of terminal-backend grammar written in domain CODE.
//
// Each form is found by its shape in the parsed source of every .ts file under src/domain, not by a list of files:
//   F506  an identifier or property named setRemainOnExit (a tmux option made a port method)
//   F506  a string naming the tmux option remain-on-exit
//   F506  a string naming the tmux-layer code tmux_probe_failed (the domain code is terminal_probe_failed; routes/seat.ts
//         translates it to the unchanged wire code, exec-cos ruling 2026-12-15)
//   F521  a string that writes an `hc attach` line, or a template whose static skeleton is an attach verb ending its options at `--`
//   F521  a string naming the Herdr agent hint HERDR_AGENT
//   F521  an array literal that is a shell argv: `["sh"]` alone, or `["sh", "-c", ...]` (a list of shell names is not)
// Comments are not code and are not counted. The population (files and string-like nodes walked) is asserted beside the zero,
// and every form is shown to fire on a control written in that form, so a zero from a broken walker cannot pass.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const DOMAIN = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "domain");

interface Hit { file: string; line: number; form: string; text: string }

function domainFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) domainFiles(path, out);
    else if (name.endsWith(".ts")) out.push(path);
  }
  return out;
}

function stringText(node: ts.Node): string | null {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) return node.text;
  return null;
}

function censusOf(file: string, source: string): { hits: Hit[]; strings: number } {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const hits: Hit[] = [];
  let strings = 0;
  const hit = (node: ts.Node, form: string): void => {
    hits.push({ file, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, form, text: node.getText(sf).slice(0, 120) });
  };
  const visit = (node: ts.Node): void => {
    if ((ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) && node.text === "setRemainOnExit") hit(node, "port method named for the tmux option");
    const text = stringText(node);
    if (text !== null) {
      strings++;
      if (text.includes("remain-on-exit")) hit(node, "tmux option name");
      if (text.includes("tmux_probe_failed")) hit(node, "tmux-layer code");
      if (/\bhc attach\b/.test(text)) hit(node, "hc attach line");
      if (text.includes("HERDR_AGENT")) hit(node, "Herdr agent hint");
    }
    if (ts.isTemplateExpression(node)) {
      // The static skeleton, each substitution as `${}`: an attach verb whose options end at `--` is a backend command line.
      const skeleton = node.head.text + node.templateSpans.map((span) => "${}" + span.literal.text).join("");
      if (!/\bhc attach\b/.test(skeleton) && /\battach (?:\$\{\})?(?:--observe )?--/.test(skeleton)) hit(node, "hc attach line");
    }
    if (ts.isArrayLiteralExpression(node)) {
      // A shell argv: "sh" alone, or "sh" then "-c". A list of shell program names (["sh", "bash", ...]) is not a command.
      const [first, second] = node.elements;
      const word = (e: ts.Expression | undefined): string | null => (e && ts.isStringLiteralLike(e) ? e.text : null);
      if (word(first) === "sh" && (node.elements.length === 1 || word(second) === "-c")) hit(node, "shell argv");
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { hits, strings };
}

describe("domain terminal grammar census (F506, F521)", () => {
  it("every form fires on a control written in it, and stays quiet in a comment", () => {
    const control = [
      "const a = { setRemainOnExit: 1 }; a.setRemainOnExit;",
      'const b = "set remain-on-exit on";',
      'const c = { code: "tmux_probe_failed" };',
      "const d = `${hc} attach ${ro ? \"--observe \" : \"\"}-- ${t}`;",
      'const e = "hc attach -- x";',
      "const f = `env HERDR_AGENT=${x} ${y}`;",
      'const g = ["sh", "-c", cmd]; const h = ["sh"]; const shells = ["sh", "bash", "dash"];',
      "// a comment saying hc attach, remain-on-exit, tmux_probe_failed, HERDR_AGENT and [\"sh\"] is not code",
    ].join("\n");
    const forms = censusOf("control.ts", control).hits.map((h) => `${String(h.line)}:${h.form}`);
    expect(forms).toEqual([
      "1:port method named for the tmux option", "1:port method named for the tmux option",
      "2:tmux option name", "3:tmux-layer code", "4:hc attach line", "5:hc attach line", "6:Herdr agent hint",
      "7:shell argv", "7:shell argv",
    ]);
  });

  it("no domain file writes terminal-backend grammar in code (population printed beside the zero)", () => {
    const files = domainFiles(DOMAIN);
    let strings = 0;
    const hits: Hit[] = [];
    for (const file of files) {
      const result = censusOf(relative(DOMAIN, file), readFileSync(file, "utf8"));
      strings += result.strings;
      hits.push(...result.hits);
    }
    console.log(`domain terminal grammar census: ${String(files.length)} files, ${String(strings)} string-like nodes, ${String(hits.length)} hits`);
    for (const h of hits) console.log(`  ${h.file}:${String(h.line)} [${h.form}] ${h.text}`);
    expect(files.length, "the walker found the domain tree").toBeGreaterThan(800);
    expect(strings, "the walker read string nodes").toBeGreaterThan(10000);
    expect(hits).toEqual([]);
  });
});
