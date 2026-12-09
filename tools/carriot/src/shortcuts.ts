/**
 * Every carriot shortcut in one place: what it does and the key for it in tmux, WezTerm and reins. The cheatsheet
 * (`carriot help`, reins `h`, prefix G) and the README table are generated from this, and a test checks that each key
 * really is bound in carriot.tmux, carriot.wezterm.lua and reins, so the lists cannot drift from the code.
 * Regenerate the README table with `bun src/shortcuts.ts`.
 */

export interface Shortcut {
  name: string;
  /** What it does, in a few words. */
  what: string;
  /** tmux key after the prefix (C-a), e.g. "Q" for prefix Q. */
  tmux?: string;
  /** WezTerm shortcut, e.g. "cmd+shift+r". */
  wezterm?: string;
  /** Key inside reins. */
  reins?: string;
}

export interface Group {
  title: string;
  items: Shortcut[];
}

export const GROUPS: Group[] = [
  {
    title: "Sessions",
    items: [
      { name: "Reins", what: "every session, full screen (again: go back)", tmux: "T", wezterm: "cmd+shift+a" },
      { name: "Picker", what: "fuzzy session picker popup (in reins: find)", tmux: "F", wezterm: "cmd+g", reins: "/" },
      { name: "Next waiting", what: "jump to the session waiting on you the longest", tmux: "b", wezterm: "cmd+b", reins: "n" },
      { name: "New agent", what: "new agent window, optional first prompt", tmux: "A", wezterm: "cmd+shift+t", reins: "a" },
      { name: "Park", what: "park the session out of sight, it keeps running", tmux: "P", wezterm: "cmd+shift+p", reins: "p" },
      { name: "Close", what: "end the session and close its pane", tmux: "X", wezterm: "cmd+shift+w", reins: "x" },
      { name: "Resume lost", what: "reopen sessions lost in the last day", tmux: "R", reins: "R" },
      { name: "Web dashboard", what: "the dashboard, on the current session", tmux: "O", wezterm: "cmd+shift+o", reins: "o" },
    ],
  },
  {
    title: "Work surfaces",
    items: [
      { name: "Review board", what: "new PRs to review, the reviews carriot ran, act on them", tmux: "B", wezterm: "cmd+shift+b", reins: "B" },
      { name: "Review queue", what: "the review-queue session, to review in a conversation", tmux: "Q", wezterm: "cmd+shift+r", reins: "Q" },
      { name: "My open PRs", what: "your open PRs and what blocks each from merging", tmux: "M", wezterm: "cmd+shift+g", reins: "P" },
      { name: "Monitors", what: "triggering, unmuted monitors; investigate one", tmux: "W", wezterm: "cmd+shift+m", reins: "M" },
      { name: "Scout", what: "the scout popup (in reins ? asks it about a session)", tmux: "S", wezterm: "cmd+shift+s", reins: "S" },
    ],
  },
  {
    title: "Help",
    items: [{ name: "Cheatsheet", what: "this list and every key", tmux: "G", wezterm: "cmd+/", reins: "h" }],
  },
];

export const ALL: Shortcut[] = GROUPS.flatMap((g) => g.items);

const cell = (v: string | undefined, prefix = "") => (v ? `${prefix}${v}` : "—");

/** The table for the terminal cheatsheet. */
export function table(bold = (s: string) => s, dim = (s: string) => s): string {
  const w = (f: (s: Shortcut) => string) => Math.max(...ALL.map((s) => f(s).length));
  const nameW = w((s) => s.name);
  const tmuxW = Math.max("tmux".length, w((s) => cell(s.tmux, "prefix ")));
  const wezW = Math.max("WezTerm".length, w((s) => cell(s.wezterm)));
  const reinsW = Math.max("reins".length, w((s) => cell(s.reins)));
  const lines = [`  ${" ".repeat(nameW)}  ${bold("tmux".padEnd(tmuxW))}  ${bold("WezTerm".padEnd(wezW))}  ${bold("reins".padEnd(reinsW))}`];
  for (const g of GROUPS) {
    lines.push(`  ${dim(g.title.toUpperCase())}`);
    for (const s of g.items) lines.push(`  ${s.name.padEnd(nameW)}  ${cell(s.tmux, "prefix ").padEnd(tmuxW)}  ${cell(s.wezterm).padEnd(wezW)}  ${cell(s.reins).padEnd(reinsW)}  ${dim(s.what)}`);
  }
  return lines.join("\n");
}

/** The README table; the test compares README.md with this. */
export function markdown(): string {
  const rows = [["", "tmux", "WezTerm", "reins", "does"], ["---", "---", "---", "---", "---"]];
  for (const g of GROUPS) {
    rows.push([`**${g.title}**`, "", "", "", ""]);
    for (const s of g.items) rows.push([s.name, s.tmux ? `\`prefix ${s.tmux}\`` : "—", s.wezterm ? `\`${s.wezterm}\`` : "—", s.reins ? `\`${s.reins}\`` : "—", s.what]);
  }
  return rows.map((r) => `| ${r.join(" | ")} |`).join("\n");
}

if (import.meta.main) console.log(markdown());
