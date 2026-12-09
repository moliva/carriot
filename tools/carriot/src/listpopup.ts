import { ansiFg, COLOUR } from "./palette";
import * as tmux from "./tmux";

/** Shared by the list popups (`carriot mine`, `carriot monitors`): colours, padding and the fzf popup itself. */

export const A = {
  red: ansiFg(COLOUR.blocked),
  amber: ansiFg(COLOUR.waiting),
  green: ansiFg(COLOUR.working),
  blue: ansiFg(COLOUR.planning),
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  reset: "\x1b[0m",
};

const ANSI = /\x1b\[[0-9;]*m|\x1b\]8;;[^\x07]*\x07/g;
export const width = (s: string) => Bun.stringWidth(s.replace(ANSI, ""));
export const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - width(s)));
/** Cuts plain text to `n` cells, ending in an ellipsis. */
export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A short message from a command a popup key runs: on the tmux status line (the popup is gone by then), else printed. */
export function say(message: string) {
  if (!tmux.flash(`carriot: ${message}`, 3500)) console.log(message);
}

export interface Popup {
  prompt: string;
  /** What the keys do, shown above the list. */
  header: string;
  /** The stored list to show at once: tab-separated `key<TAB>row` lines, the first being the status line. */
  initial: string;
  /** Commands for fzf, each ending where `{1}` (the row's key) goes. */
  preview: string;
  enter: string;
  open: string;
  /** Prints the list, fetching first when it is stale. */
  reload: string;
  /** The same, fetching whatever its age. */
  reloadForce: string;
  /** More `--bind` values, e.g. `ctrl-g:become(…)`. */
  binds?: string[];
}

/**
 * fzf on the stored list. `reload-sync` fetches when the list is stale and swaps the result in only when it is done,
 * so the old rows stay visible (a plain `reload` would blank them while the source answers). The first line of the
 * list is a header line: how old it is, or why the last refresh failed.
 */
export function popup(p: Popup): Promise<never> {
  if (!Bun.which("fzf")) {
    console.error("fzf not found");
    process.exit(1);
  }
  const fzf = Bun.spawn(
    [
      "fzf",
      "--ansi",
      "--no-sort",
      "--layout=reverse",
      "--delimiter=\t",
      "--with-nth=2",
      "--header-lines=1",
      `--prompt=${p.prompt} › `,
      `--header=${p.header}`,
      `--preview=${p.preview} {1}`,
      "--preview-window=down,55%,wrap",
      `--bind=enter:become(${p.enter} {1})`,
      `--bind=ctrl-o:execute-silent(${p.open} {1})`,
      `--bind=ctrl-r:reload-sync(${p.reloadForce})`,
      // Not `start`: a reload then, even a sync one, drops the list piped in before it is drawn. `load` comes once that list
      // is in; it unbinds itself so the reload's own load does not start another.
      `--bind=load:unbind(load)+reload-sync(${p.reload})`,
      ...(p.binds ?? []).map((b) => `--bind=${b}`),
    ],
    { stdin: "pipe", stdout: "inherit", stderr: "inherit" },
  );
  fzf.stdin.write(`${p.initial}\n`);
  fzf.stdin.end();
  return fzf.exited.then((code) => process.exit(code === 130 ? 0 : code));
}
