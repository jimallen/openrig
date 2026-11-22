// workspaces-sgoa: the domain's question to the host that typed a seat's launch line: is that line still pending? A launch stages
// its command in a script that removes itself when the shell runs it, and types a short line that runs the script. While the
// script is still there, the shell has not run the line YET: its startup may be slow, or waiting on the terminal (an update or
// [y/n] prompt) that ate or holds the line. It is never proof the line will not run later (verify-qa, sgoa review: a 35 s
// startup ran the queued line after a 30 s readiness timeout). The tmux and hc hosts implement this port.

export interface LaunchLineObservation {
  /** True while the last launch script staged for `target` is still there (its shell has not run the line yet). False when
   *  nothing was staged, the script is gone, or it cannot be told: no claim without evidence. */
  launchLinePending(target: string): Promise<boolean>;
}
