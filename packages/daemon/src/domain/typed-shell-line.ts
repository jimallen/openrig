// workspaces-sgoa: the one rule for a line typed into a shell. It starts with a space. A shell's startup can still be reading the
// terminal when the line arrives (oh-my-zsh's update prompt reads one key): it eats the space, not the line's first character
// (the `.` of `. <script>` would leave the bare 0600 path to run: "permission denied", and no launch). zsh, bash and fish also
// keep a space-led line out of history. Pure; the tmux and hc hosts and the resume probe type through it.

/** The line as typed into a shell: led by one space. */
export function typedShellLine(line: string): string {
  return ` ${line}`;
}
