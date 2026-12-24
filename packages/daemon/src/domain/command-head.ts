// workspaces-bh7w0, reviews 368b and 368c: how much of a command line of ps is read. A compiler names every source file of its module on its command line (hundreds of KB), a
// host that builds runs hundreds of them, and any word looked for may be there: in a path, a module name, a define. So:
//   - which program a line runs is told from its head alone;
//   - a line is read whole only when it runs the program looked for: under its own name, as what a shell runs, or as the first script of an interpreter. No
//     other word can bring that about.
// A line of any other process is still searched, to the end of its head.

/** Far past where a runtime is named (within 71 characters on two hosts with every kind of seat), and little enough to read of every process there is. */
export const COMMAND_HEAD_CHARS = 4_096;

/** The first whole words of a command line, COMMAND_HEAD_CHARS at most. A word the limit falls in is left out: half of a path could spell a program. */
export function commandHead(command: string): string {
  if (command.length <= COMMAND_HEAD_CHARS) return command;
  let end = COMMAND_HEAD_CHARS;
  while (end > 0 && !/\s/.test(command.charAt(end))) end -= 1;
  return command.slice(0, end);
}

/** The words of a command line, each read when it is asked for, without the quotes around it. */
function* wordsOf(text: string): Generator<string, undefined> {
  for (const [word] of text.matchAll(/\S+/g)) yield word.replace(/^"(.*)"$/, "$1");
}

/** What the options of a shell come to: -c was among them, the commands come from the input, it only reads and runs nothing, it only lists strings. */
interface Started { command: boolean; fromInput: boolean; readsOnly: boolean; lists: boolean }
type Long = "flag" | "valued" | "runs-nothing";

/** How a shell reads the options it is started with. Asked of the shells themselves (bash 5.2, dash 0.5, zsh 5.9): command-head-shells.test.ts asks them again. */
interface ShellOptions {
  /** Letters that take the next word as a value, one each, also from within a cluster: -euo pipefail. */
  readonly valued: string;
  /** Whether the value may stand in the same word (-opipefail), so that the letters after o are none. */
  readonly attached: boolean;
  /** A letter that ends the options, as -- does. */
  readonly ends: string;
  /** What a letter, or the name after -o, changes; on is false after a plus sign. */
  readonly letter: (letter: string, on: boolean, started: Started) => void;
  readonly named: (name: string, on: boolean, started: Started) => void;
  /** What a long option is; undefined when the word is none. isFirst: only long options came before it. */
  readonly long: (word: string, isFirst: boolean, started: Started) => Long | undefined;
}

/** Bash takes its long options before all others only, with one dash or two. */
const BASH_LONG: readonly (readonly [RegExp, Long])[] = [
  [/^--?(?:debugger|login|noediting|noprofile|norc|posix|pretty-print|protected|restricted|verbose|wordexp)$/, "flag"],
  [/^--?(?:init-file|rcfile)$/, "valued"], [/^--?(?:dump-po-strings|dump-strings|help|version)$/, "runs-nothing"],
];
const BASH: ShellOptions = {
  valued: "oO", attached: false, ends: "",
  letter: (letter, on, started) => {
    if (letter === "s") started.fromInput = true;
    else if (letter === "D") started.lists = true;
    else if (letter === "n") started.readsOnly = on;
  },
  named: (name, on, started) => { if (name === "noexec") started.readsOnly = on; },
  long: (word, isFirst) => (isFirst ? BASH_LONG.find(([names]) => names.test(word))?.[1] : undefined),
};
const DASH: ShellOptions = {
  valued: "o", attached: false, ends: "",
  letter: (letter, on, started) => {
    if (letter === "s") started.fromInput = on;
    else if (letter === "n") started.readsOnly = on;
  },
  named: (name, on, started) => {
    if (name === "stdin") started.fromInput = on;
    else if (name === "noexec") started.readsOnly = on;
  },
  long: () => undefined,
};
/** Every option of zsh has a name, for -o and as a long option; case, _ and - in it do not count, and no before it turns it round. */
function zshNamed(name: string, on: boolean, started: Started): void {
  const [, no, plain] = /^(no)?(.*)$/.exec(name.toLowerCase().replace(/[_-]/g, "")) ?? [];
  const set = no === undefined ? on : !on;
  if (plain === "exec") started.readsOnly = !set;
  else if (plain === "shinstdin" || plain === "stdin") started.fromInput = set;
}
const ZSH: ShellOptions = {
  valued: "o", attached: true, ends: "b",
  letter: DASH.letter,
  named: zshNamed,
  long: (word, isFirst, started) => {
    if (!/^--[a-z]/i.test(word)) return undefined;
    if (word === "--help" || word === "--version") return "runs-nothing";
    if (isFirst && word === "--emulate") return "valued";
    zshNamed(word.slice(2), true, started);
    return "flag";
  },
};
/** Which shell sh is depends on the host. */
const SHELLS: ReadonlyMap<string, readonly ShellOptions[]> = new Map([["bash", [BASH]], ["dash", [DASH]], ["zsh", [ZSH]], ["sh", [DASH, BASH, ZSH]]]);

/** One word of single-letter options. How many of the words after it are values, and whether it ends the options. */
function readLetters(word: string, next: readonly string[], shell: ShellOptions, started: Started): { values: number; ended: boolean } {
  const on = word.startsWith("-");
  let values = 0;
  let ended = word === "-" || word === "--";
  for (let at = 1; at < word.length && !ended; at += 1) {
    const letter = word.charAt(at);
    if (shell.valued.includes(letter)) {
      const attached = shell.attached ? word.slice(at + 1) : "";
      shell.named(attached === "" ? next[values] ?? "" : attached, on, started);
      if (attached !== "") break;
      values += 1;
    } else if (letter === "c") started.command = true;
    else if (letter === shell.ends) ended = true;
    else shell.letter(letter, on, started);
  }
  return { values, ended };
}

/** What a shell runs: the first word that is no option, as a script, or with -c anywhere among the options as the start of the command string. The words after it are its
 *  arguments. Undefined when it runs none. */
function shellProgram(words: readonly string[], shell: ShellOptions): string | undefined {
  const started: Started = { command: false, fromInput: false, readsOnly: false, lists: false };
  let isFirst = true;
  let i = 0;
  for (let ended = false; !ended && i < words.length; i += 1) {
    const word = words[i] ?? "";
    const long = shell.long(word, isFirst, started);
    if (long === "runs-nothing") return undefined;
    if (long !== undefined) { if (long === "valued") i += 1; continue; }
    if (!/^[-+]/.test(word)) break;
    isFirst = false;
    const read = readLetters(word, words.slice(i + 1, i + 1 + word.length), shell, started);
    i += read.values;
    ended = read.ended;
  }
  return started.readsOnly || started.lists || (started.fromInput && !started.command) ? undefined : words[i];
}

/** The other programs that run a script they are given: node /opt/bin/codex. */
const INTERPRETER = /^(?:node|bun|deno|python[\d.]*)$/;
/** Their options that take the next word as a value. */
const TAKES_VALUE: ReadonlySet<string> = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file"]);
/** Their options that take none, so that the word after one is the script. */
const TAKES_NONE = /^(?:--|--no-[\w-]+|--trace-[\w-]+|--enable-source-maps|-u|-i|-m)$/;

/** The first script of such a program. A word after an option not known here may be the value of that option, so it is not taken for the script. */
function firstScript(words: Iterator<string, undefined>, hasRun: boolean): string | undefined {
  let before = "";
  for (let word = words.next().value; word !== undefined; word = words.next().value) {
    if (!word.startsWith("-") && !TAKES_VALUE.has(before) && !(hasRun && word === "run")) {
      return !before.startsWith("-") || before.includes("=") || TAKES_NONE.test(before) ? word : undefined;
    }
    before = word;
  }
  return undefined;
}

/** Whether a command line runs the program that isProgram tells: as its own name, as what a shell runs, or as the first script of an interpreter. */
export function runsProgram(command: string, isProgram: (word: string) => boolean): boolean {
  const words = wordsOf(commandHead(command));
  const program = words.next().value;
  if (program === undefined) return false;
  if (isProgram(program)) return true;
  const name = program.split("/").pop() ?? "";
  const shells = SHELLS.get(name);
  if (shells !== undefined) {
    const given = [...words];
    return shells.some((shell) => { const run = shellProgram(given, shell); return run !== undefined && isProgram(run); });
  }
  const script = INTERPRETER.test(name) ? firstScript(words, name === "bun") : undefined;
  return script !== undefined && isProgram(script);
}

/** What may be read of a command line by a search for a program: the whole line when it runs that program, else its head. */
export function readableCommand(command: string, isProgram: (word: string) => boolean): string {
  return runsProgram(command, isProgram) ? command : commandHead(command);
}
