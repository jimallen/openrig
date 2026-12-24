// workspaces-bh7w0, reviews 368b and 368c: how much of a command line of ps is read. A compiler names every source file of its module on its command line (hundreds of KB), a
// host that builds runs hundreds of them, and any word looked for may be there: in a path, a module name, a define. So:
//   - which program a line runs is told from its head alone;
//   - a line is read whole only when it runs the program looked for: under its own name, or as the first script of an interpreter. No other word can bring that about.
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

/** Programs that run the script they are given. A seat may be started through one: /bin/sh /shim/claude, node /opt/bin/codex. */
const INTERPRETER = /^(?:node|bun|deno|python[\d.]*|sh|bash|zsh|dash)$/;
/** Their options that take the next word as a value. */
const TAKES_VALUE: ReadonlySet<string> = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file"]);
/** Their options that take none, so that the word after one is the script. */
const TAKES_NONE = /^(?:--|--no-[\w-]+|--trace-[\w-]+|--enable-source-maps|-[lixu]*c|-[lixu]+|-m)$/;

/** Whether a command line runs the program that isProgram tells: as its own name, or as the first script of an interpreter. A word after an option not known here may be the
 *  value of that option, so it is not taken for the script. */
export function runsProgram(command: string, isProgram: (word: string) => boolean): boolean {
  let before = "";
  for (const [quoted] of commandHead(command).matchAll(/\S+/g)) {
    const word = quoted.replace(/^"(.*)"$/, "$1");
    if (before === "") {
      if (isProgram(word)) return true;
      if (!INTERPRETER.test(word.split("/").pop() ?? "")) return false;
    } else if (!word.startsWith("-") && word !== "run" && !TAKES_VALUE.has(before)) {
      return isProgram(word) && (!before.startsWith("-") || before.includes("=") || TAKES_NONE.test(before));
    }
    before = word;
  }
  return false;
}

/** What may be read of a command line by a search for a program: the whole line when it runs that program, else its head. */
export function readableCommand(command: string, isProgram: (word: string) => boolean): string {
  return runsProgram(command, isProgram) ? command : commandHead(command);
}
