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

/** A seat may be started through a shell: /bin/sh /shim/claude, bash -c claude. */
const SHELL = /^(?:sh|bash|dash|zsh)$/;
/** The options of a shell that take the next word: -o and -O, alone or last in a cluster, and two of bash. */
const SHELL_TAKES_VALUE = /^(?:[-+][a-zA-Z]*[oO]|--rcfile|--init-file)$/;

/** What a shell runs: the first word after its options, be it a script or the start of the command string of -c, whose options may come before or after it. The words
 *  after that one are its arguments. */
function shellProgram(words: Iterator<string, undefined>): string | undefined {
  for (let word = words.next().value; word !== undefined; word = words.next().value) {
    if (word === "-" || word === "--") return words.next().value;
    if (!/^[-+]/.test(word)) return word;
    // With -s the commands come from the input, and the words are arguments.
    if (/^-[a-zA-Z]*s/.test(word)) return undefined;
    if (SHELL_TAKES_VALUE.test(word)) words.next();
  }
  return undefined;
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
  const run = SHELL.test(name) ? shellProgram(words) : INTERPRETER.test(name) ? firstScript(words, name === "bun") : undefined;
  return run !== undefined && isProgram(run);
}

/** What may be read of a command line by a search for a program: the whole line when it runs that program, else its head. */
export function readableCommand(command: string, isProgram: (word: string) => boolean): string {
  return runsProgram(command, isProgram) ? command : commandHead(command);
}
