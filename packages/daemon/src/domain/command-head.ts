// workspaces-bh7w0, review-368b: how much of a command line of ps is read to tell which program it runs. A compiler names every source file of its module on its command
// line (hundreds of KB), a host that builds runs hundreds of them, and any word looked for may be part of a path there. So which program a line runs is told from its head
// alone, whatever the rest holds; the whole line is read only of a process whose head names the runtime looked for.

/** Far past where a runtime is named (within 44 characters on a host with every kind of seat), and little enough to read of every process there is. */
export const COMMAND_HEAD_CHARS = 4_096;

/** The first whole words of a command line, COMMAND_HEAD_CHARS at most. A word the limit falls in is left out: half of a path could spell a program. */
export function commandHead(command: string): string {
  if (command.length <= COMMAND_HEAD_CHARS) return command;
  let end = COMMAND_HEAD_CHARS;
  while (end > 0 && !/\s/.test(command.charAt(end))) end -= 1;
  return command.slice(0, end);
}
