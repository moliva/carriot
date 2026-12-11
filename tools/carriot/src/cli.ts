import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { adapt as claude } from "./adapters/claude";
import { CATEGORIES, parseCategory } from "./category";
import * as core from "./core";
import * as db from "./db";
import { ansiFg, COLOUR, DELTA_THEME, GLOW_STYLE } from "./palette";
import { table as shortcutTable } from "./shortcuts";
import * as tmux from "./tmux";
import { BLOCKED, isStale, label, needsYou, type SessionRow, type State } from "./types";

const ADAPTERS: Record<string, (payload: any) => ReturnType<typeof claude>> = { claude };

const C = {
  red: ansiFg(COLOUR.blocked),
  yellow: ansiFg(COLOUR.waiting),
  green: ansiFg(COLOUR.working),
  blue: ansiFg(COLOUR.planning),
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  reset: "\x1b[0m",
};
const color = (s: SessionRow) =>
  isStale(s) ? C.dim : needsYou(s) ? C.red : s.state === "waiting" ? C.yellow : s.mode === "plan" ? C.blue : C.green;

const self = () => `${process.env.CARRIOT_BIN ?? "carriot"}`;

const CHEATSHEET = (c: typeof C) => `${c.bold}CARRIOT CHEATSHEET${c.reset}  ${c.dim}one chariot, many horses: see who is pulling and who is waiting on you${c.reset}

${c.bold}CATEGORIES${c.reset}  every session is dev, review, alert or misc (set when started, from its first prompt, or by its work);
  reins: t retags the selected session, v groups the list by category, f shows one kind only, / finds by it
  carriot tag [name] <category> sets it, carriot ls --category C lists one kind

${c.bold}TICKETS AND PRS${c.reset}  each session shows its ticket and PR (#123 ✓/…/✗ CI, changes/approved); the watcher checks
  every 2 min and turns a session red when CI fails, changes are requested or new comments land (your next prompt clears it)

${c.bold}STANDING SESSIONS${c.reset}  work you keep open all the time, in a tmux session of their own (carriot-standing), defined in
  ~/.config/carriot/standing.json: carriot standing <name> starts one, focuses it when it runs, and from inside goes back
  (no key opens one by default)

${c.bold}ALFRED${c.reset}  carriot alfred install, then cs: jump to a session (⌘ PR, ⌥ ticket, ⌃ dashboard), open reins, or paste a
  ticket (ABC-12 / Linear link) to start a session on it, a PR (repo#123 / link) to start a /review-pr session, a Datadog
  monitor link to start an alert investigation, or any other text to start a session whose first prompt it is.
  carriot alfred act <text> does the first matching one for selected text (a Universal Action in Alfred works in any app)

${c.bold}NOTIFICATIONS${c.reset}  when a session starts needing you and you are not looking at it; click jumps there
  CARRIOT_NOTIFY=blocked skips "your turn", =off silences them

${c.bold}AFTER A REBOOT${c.reset}  sessions come back on their own once tmux restores its windows. If any are missing:
  prefix R (or R in reins) reopens everything lost in the last day; older ones: reins, e, then enter on each

${c.red}●${c.reset} needs you   ${c.yellow}●${c.reset} your turn   ${c.blue}●${c.reset} planning   ${c.green}●${c.reset} working
idle: no activity for a day (CARRIOT_STALE_AFTER_HOURS); grouped last, grey ○ in tmux; prefix b reaches them only when nothing active waits
⏸ parked (hidden tmux session)   ◌ bg (claude --bg, detached)   ◉ bg (attached in a window)
enter / jump reconnects anything: parked sessions come back, background ones open a \`claude attach\` window

${c.bold}SHORTCUTS${c.reset}  ${c.dim}tmux prefix = C-a · WezTerm needs no prefix · reins keys work inside reins (h there shows this)${c.reset}
${shortcutTable((x) => `${c.bold}${x}${c.reset}`, (x) => `${c.dim}${x}${c.reset}`)}
  ${c.dim}each popup lists its own keys at the top; the sections below describe them${c.reset}

${c.bold}REINS${c.reset}  ${c.dim}carriot reins${c.reset}
  j k  ↑ ↓  ^n ^p   move between sessions        g G   first / last
  /                 fuzzy find (type to narrow, enter jumps, esc clears)
  s                 sort: longest waiting first / most recent first
  enter             jump to the session's pane   n     jump to next waiting
  1 2 3 4  tab      overview / plan / PR preview / terminal
  J K  ^d ^u  space scroll the right-hand pane
  enter on ended    resume it (claude --resume in a new window, same directory and mode)
  R                 resume every session lost in the last day
  e                 show every session ended in the last week (default: only lost ones)
  r                 reply (type, enter sends, esc cancels)
  p                 park / unpark; detach from a background session
  a                 new agent window (type an optional first prompt, enter starts it)
  x                 close the selected session and its pane (y to confirm)
  o                 open in the web dashboard    q     quit
  ?                 send a question to the scout about the selected session (opens its popup); tab switches to all sessions
  b                 report panel: brief on request (waiting on you, changes since your last visit), write-up
  w                 write-up of the last 24h for your team (copied to the clipboard; also carriot writeup)
  S                 scout popup for follow-up questions (prefix S or prefix d hides it); c ends it (or prefix X / /exit inside it)
  h                 this cheatsheet in a popup (also prefix G, cmd+/)
  B                 review board popup    P  your open PRs popup    M  triggering monitors popup

${c.bold}PULL REQUESTS POPUP${c.reset}  ${c.dim}carriot mine${c.reset}
  enter             jump to the session on that PR (opens it on GitHub when none)
  ctrl-o            open on GitHub    ctrl-r refresh    esc close
  blockers          conflict · ci✗ failing checks · changes · threads (unresolved) · specter✗ · review · behind

${c.bold}REVIEW BOARD POPUP${c.reset}  ${c.dim}carriot reviews${c.reset}
  enter             act on a PR: approve silently / with nitpicks / request changes, after you confirm what would be
                    posted; a queued PR is reviewed now; otherwise jump to its session (GitHub when none)
  ctrl-t            auto-review on / off (off to start with)    ctrl-l  the review's log
  ctrl-e            review it in a session    ctrl-o  GitHub
  ctrl-a            show the approved ones    ctrl-r  refresh    esc  close

${c.bold}MONITORS POPUP${c.reset}  ${c.dim}carriot monitors${c.reset}
  enter             jump to the session looking into that monitor, or start one (read-only investigation)
  ctrl-o            open in Datadog   ctrl-r refresh    ctrl-t automatic refresh on / off    esc close

${c.bold}PICKER POPUP${c.reset}  ${c.dim}carriot pick${c.reset}
  type to filter    enter jump    ctrl-p plan    ctrl-r PR preview
  ctrl-s terminal   ctrl-o web    ctrl-x park       ctrl-l reload

${c.bold}WEB DASHBOARD${c.reset}
  carriot open        open it on the current session (Carriot.app if installed, else a browser window)
  carriot app install build Carriot.app (own window and Dock icon) into ~/Applications
  carriot serve       run the server in the foreground instead
  carriot stop        stop the background server
  j k move · 1-4 tabs · t back to the terminal · o open in terminal · reply box at the bottom · enable notifications in the sidebar

${c.bold}COMMANDS${c.reset}
  carriot new [prompt]          new tmux window running claude --dangerously-skip-permissions
            [--bg]            start it as a background session instead (needs a prompt)
            [--here|--cwd D]  start in this pane's directory / D (default: carriot root)
            [--safe]          keep normal permission prompts
            [--name N]        window name (default: claude)
            [--category C]    dev, review, alert or misc (otherwise the first prompt or the work decides)
            [-d|--detach]     start it parked, without switching to it (for agents spawning sessions)
  carriot ls [--json]           list live sessions, most urgent first
            [--category C]    only that category
  carriot tag [name|id] [C]     show or set a session's category: dev, review, alert, misc (no name: this pane;
                              --clear lets it follow its work again)
  carriot scout                 show the scout in a popup from anywhere (from the scout: hide it)
  carriot standing [name]       open or focus a standing session (none: list them and whether they run)
  carriot next                  jump to the session that has waited the longest
  carriot jump <name|id>        switch tmux to a session (unparks or attaches first)
  carriot park [name|id]        move a session out of sight; it keeps running
                              (no argument: the current pane; background sessions detach)
  carriot unpark <name|id>      bring a parked session back without switching to it
  carriot close [name|id]       end a session and close its pane (no argument: the current pane);
                              background sessions are stopped. Bring it back with carriot resume
  carriot resume <name|id>      reopen an ended session (claude --resume, same directory and mode)
  carriot resume --lost         reopen everything lost in the last day (crash, reboot, killed window)
  carriot ls --ended            list ended sessions from the last week
  carriot prs                   refresh and list each session's ticket and PR (CI, review, comments)
  carriot writeup [--hours N]   status update of the last N hours (default 24), written by the scout
  carriot watch                 PR watcher loop (tmux starts it; one copy at a time)
  carriot plan <name|id>        show the latest plan
  carriot pr <name|id>          show the latest PR preview
  carriot screen <name|id>      print the session's terminal
  carriot prune                 forget sessions whose pane is gone
  carriot emit --agent A --session S --state STATE [--detail D]
                              report state from agents without a hook adapter
  carriot hook <agent>          hook entry point (agents: ${Object.keys(ADAPTERS).join(", ")})

${c.bold}ENVIRONMENT${c.reset}
  CARRIOT_PR_GATE=0   record PR previews without asking for confirmation
  CARRIOT_PORT        dashboard port (7777)      CARRIOT_DEBUG=1   log raw hook payloads
  CARRIOT_DB          database path (~/.local/state/carriot/carriot.db)
`;

function usage(): never {
  console.log(CHEATSHEET(C));
  process.exit(1);
}

function need(ref: string | undefined): SessionRow {
  core.reconcile();
  const s = ref ? core.resolve(ref) : null;
  if (!s) {
    console.error(`no live session matching '${ref ?? ""}'`);
    process.exit(1);
  }
  return s;
}

function which(bin: string): boolean {
  return Bun.which(bin) !== null;
}

async function pipeTo(cmd: string[], input: string) {
  const p = Bun.spawn(cmd, { stdin: "pipe", stdout: "inherit", stderr: "inherit" });
  p.stdin.write(input);
  p.stdin.end();
  await p.exited;
}

async function markdown(text: string) {
  const width = Number(process.env.FZF_PREVIEW_COLUMNS) || process.stdout.columns || 100;
  if (which("glow")) return pipeTo(["glow", "-s", GLOW_STYLE, "-w", String(Math.min(width, 120)), "-"], text);
  if (which("bat")) return pipeTo(["bat", "-l", "md", "--style=plain", "--color=always", "--paging=never"], text);
  process.stdout.write(`${text}\n`);
}

async function diff(text: string) {
  if (which("delta")) return pipeTo(["delta", "--paging=never", ...DELTA_THEME], text);
  const out = text
    .split("\n")
    .map((l) =>
      l.startsWith("diff --git") ? `\n${C.bold}${l}${C.reset}`
      : l.startsWith("+++") || l.startsWith("---") ? `${C.bold}${l}${C.reset}`
      : l.startsWith("@@") ? `${C.blue}${l}${C.reset}`
      : l.startsWith("+") ? `${C.green}${l}${C.reset}`
      : l.startsWith("-") ? `${C.red}${l}${C.reset}`
      : l,
    )
    .join("\n");
  process.stdout.write(`${out}\n`);
}

const WHERE: Record<string, string> = { parked: "⏸ parked", background: "◌ bg", attached: "◉ bg" };

/**
 * Feedback for commands bound to tmux keys: printed output there opens a view you must dismiss,
 * so inside tmux it becomes a short status-line message instead.
 */
function notify(message: string, error = false) {
  // TMUX alone (no pane) is a tmux hook such as tmux-resurrect's post-restore one.
  if ((process.env.TMUX_PANE || process.env.TMUX) && tmux.flash(`carriot: ${message}`, error ? 4000 : 3000)) return;
  if (error) {
    console.error(message);
    process.exit(1);
  }
  console.log(message);
}

function reconnectAndJump(s: SessionRow) {
  const r = core.reconnect(s);
  if (r.error || !r.pane) return notify(r.error ?? "could not reach that session", true);
  tmux.jump(r.pane, !process.env.TMUX);
}

function row(s: SessionRow, width = 40): string {
  const where = core.location(s);
  const name = `${core.displayName(s).slice(0, where ? 19 : 28)}${where ? ` ${C.dim}${WHERE[where]}${C.reset}${C.bold}` : ""}`;
  const pad = 28 - Bun.stringWidth(name.replace(/\x1b\[[0-9;]*m/g, ""));
  const padded = `${name}${" ".repeat(Math.max(0, pad))}`;
  const st = label(s).padEnd(14);
  const age = core.ago(isStale(s) ? s.updated_at : s.state_since).padStart(4);
  // The ticket and PR reference sit before the detail so fzf (which searches only the displayed row) can match them.
  const refs = core.workRefs(s).join(" ");
  const detail = (s.detail ?? "").replace(/\s+/g, " ").slice(0, refs ? Math.max(10, width - refs.length - 2) : width);
  return `${color(s)}●${C.reset} ${C.bold}${padded}${C.reset} ${color(s)}${st}${C.reset} ${C.dim}${age}  ${core.categoryOf(s).padEnd(6)}${C.reset}  ${refs ?`${C.dim}${refs}${C.reset}  ` : ""}${detail}`;
}

async function preview(s: SessionRow) {
  console.log(`${C.bold}${core.displayName(s)}${C.reset}  ${color(s)}${label(s)}${C.reset} for ${core.ago(s.state_since)}`);
  console.log(`${C.dim}${s.agent} · ${s.cwd ?? "?"} · ${s.tmux_target ?? s.pane ?? "no tmux"} · ${s.id.slice(0, 8)}${C.reset}`);
  const plan = db.latestArtifact(s.id, "plan");
  const pr = db.latestArtifact(s.id, "pr");
  if (plan || pr)
    console.log(`${C.dim}${[plan && "ctrl-p: plan", pr && "ctrl-r: PR preview"].filter(Boolean).join(" · ")}${C.reset}`);
  if (s.last_prompt) console.log(`\n${C.bold}› ${s.last_prompt}${C.reset}`);
  if (s.state === "pr_review" && pr) {
    const meta = JSON.parse(pr.meta ?? "{}");
    console.log(`\n${C.bold}PR: ${pr.title}${C.reset}  ${C.dim}${meta.head} → ${meta.base} · ${meta.stat ?? ""}${C.reset}`);
  } else if (s.state === "plan_review" && plan) {
    console.log("");
    await markdown(plan.body.split("\n").slice(0, 60).join("\n"));
    return;
  }
  const body = s.state === "waiting" && s.last_message ? s.last_message : s.detail;
  if (body) {
    console.log("");
    await markdown(body.split("\n").slice(-40).join("\n"));
  }
}

async function pick() {
  if (!which("fzf")) {
    console.error("fzf not found");
    process.exit(1);
  }
  const bin = self();
  const p = Bun.spawn(
    [
      "fzf",
      "--ansi",
      "--no-sort",
      "--layout=reverse",
      "--delimiter=\t",
      "--with-nth=2",
      "--prompt=agents › ",
      "--header=enter jump · ctrl-p plan · ctrl-r PR · ctrl-s screen · ctrl-o web · ctrl-x park · ctrl-l reload",
      `--preview=${bin} preview {1}`,
      "--preview-window=down,60%,wrap",
      `--bind=enter:become(${bin} jump {1})`,
      `--bind=ctrl-p:execute(${bin} plan {1} | less -R)`,
      `--bind=ctrl-r:execute(${bin} pr {1} | less -R)`,
      `--bind=ctrl-s:execute(${bin} screen {1} | less -R +G)`,
      `--bind=ctrl-o:execute-silent(${bin} open {1})`,
      `--bind=ctrl-x:execute-silent(${bin} park {1})+reload(${bin} ls --fzf)`,
      `--bind=ctrl-l:reload(${bin} ls --fzf)`,
      `--bind=start:reload(${bin} ls --fzf)`,
    ],
    { stdin: "pipe", stdout: "inherit", stderr: "inherit" },
  );
  p.stdin.end();
  process.exit(await p.exited);
}

const stateDir = () => dirname(db.DB_PATH);
// Sessions start from the carriot root so its project settings (and the carriot hooks) apply.
const CARRIOT_ROOT = process.env.CARRIOT_NEW_CWD ?? join(import.meta.dir, "../../..");
const pidFile = () => join(stateDir(), "serve.pid");

async function serverUp(port: string): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(500) })).ok;
  } catch {
    return false;
  }
}

/** Starts `carriot serve` detached (it outlives the caller) unless something already answers on the port. */
async function ensureServer(port: string): Promise<boolean> {
  if (await serverUp(port)) return true;
  mkdirSync(stateDir(), { recursive: true });
  const log = openSync(join(stateDir(), "serve.log"), "a");
  const child = spawn(process.execPath, [join(import.meta.dir, "cli.ts"), "serve", "--port", port], {
    detached: true,
    stdio: ["ignore", log, log],
    env: process.env,
  });
  child.unref();
  for (let i = 0; i < 40; i++) {
    await Bun.sleep(100);
    if (await serverUp(port)) return true;
  }
  return false;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "hook": {
      const agent = rest[0] ?? "claude";
      const adapter = ADAPTERS[agent];
      if (!adapter) return;
      const response = core.handle(agent, await Bun.stdin.text(), adapter);
      if (response) process.stdout.write(JSON.stringify(response));
      return;
    }
    case "emit": {
      const { values: v } = parseArgs({
        args: rest,
        options: {
          agent: { type: "string" },
          session: { type: "string" },
          state: { type: "string" },
          detail: { type: "string" },
          cwd: { type: "string" },
          mode: { type: "string" },
          title: { type: "string" },
        },
      });
      if (!v.agent || !v.session) usage();
      core.ingest({
        agent: v.agent,
        sessionId: v.session,
        state: v.state as State | undefined,
        detail: v.detail,
        cwd: v.cwd ?? process.cwd(),
        mode: v.mode,
        title: v.title,
        pane: process.env.TMUX_PANE,
        refreshTmux: true,
      });
      return;
    }
    case "ls": {
      core.reconcile({ background: true });
      const only = rest.includes("--category") ? parseCategory(rest[rest.indexOf("--category") + 1]) : undefined;
      if (only === null) return notify(`--category needs one of: ${CATEGORIES.join(", ")}`, true);
      const everyone = rest.includes("--ended") ? db.endedSessions(7 * 24 * 3600_000) : core.sorted();
      const list = only ? everyone.filter((s) => core.categoryOf(s) === only) : everyone;
      if (rest.includes("--json")) return console.log(JSON.stringify(list.map((s) => ({ ...s, category: core.categoryOf(s) })), null, 2));
      const width = Math.max(20, (process.stdout.columns ?? 120) - 63);
      if (rest.includes("--fzf")) return console.log(list.map((s) => `${s.id}\t${row(s, width)}`).join("\n"));
      if (!list.length) return console.log(`${C.dim}no live sessions${C.reset}`);
      return console.log(list.map((s) => row(s, width)).join("\n"));
    }
    case "preview":
      return preview(need(rest[0]));
    case "next": {
      core.reconcile({ background: true });
      const s = core.sorted().find((x) => x.state !== "working" && x.pane !== process.env.TMUX_PANE);
      if (!s) return notify("nobody is waiting on you");
      return reconnectAndJump(s);
    }
    case "jump":
      return reconnectAndJump(need(rest[0]));
    case "tag": {
      // carriot tag [name|id] [category|--clear]; with one word it is the category and the session is this pane's,
      // unless it is not a category but names a session, which shows that session's category.
      core.reconcile();
      const clear = rest.includes("--clear");
      const words = rest.filter((w) => w !== "--clear");
      const show = (s: SessionRow) => console.log(`${core.displayName(s)}: ${core.categoryOf(s)}${s.category ? "" : " (from its work)"}`);
      let wanted = clear ? null : words.length ? parseCategory(words[words.length - 1]) : undefined;
      let ref = words.length > (clear ? 0 : 1) ? words[0] : undefined;
      if (wanted === null && !clear) {
        const lone = words.length === 1 ? core.resolve(words[0], { ended: true }) : null;
        if (!lone) return notify(`not a category: ${words[words.length - 1]} (${CATEGORIES.join(", ")})`, true);
        [ref, wanted] = [words[0], undefined];
      }
      const pane = process.env.TMUX_PANE;
      const s = ref ? core.resolve(ref, { ended: true }) : core.sorted().find((x) => x.pane === pane);
      if (!s) return notify(`no session matching '${ref ?? ""}'${ref ? "" : " (not in a tracked pane)"}`, true);
      if (wanted === undefined) return show(s);
      db.setCategory(s.id, wanted);
      return notify(`${core.displayName(s)} is now ${core.categoryOf(db.getSession(s.id) ?? s)}${wanted ? "" : " (from its work)"}`);
    }
    case "park": {
      core.reconcile();
      const pane = process.env.TMUX_PANE;
      const s = rest[0] ? need(rest[0]) : core.sorted().find((x) => x.pane === pane);
      if (!s) {
        if (pane && tmux.park(pane)) return notify("parked this pane");
        return notify("no session to park", true);
      }
      const r = core.sendAway(s);
      return notify(r.message, !r.ok);
    }
    case "close": {
      core.reconcile();
      const pane = process.env.TMUX_PANE;
      const s = rest[0] ? need(rest[0]) : core.sorted().find((x) => x.pane === pane);
      if (!s && pane && tmux.isScout(pane)) return tmux.killPane(pane);
      if (!s) return notify("no agent session in this pane", true);
      const r = core.close(s);
      return notify(r.message, !r.ok);
    }
    case "resume": {
      core.reconcile();
      if (rest.includes("--lost")) {
        const r = core.resumeLost();
        return notify(r.message, !r.ok);
      }
      const s = rest[0] ? core.resolve(rest[0], { ended: true }) : null;
      if (!s) return notify(rest[0] ? `no session matching '${rest[0]}'` : "usage: carriot resume <name|id> | --lost", true);
      const r = core.resume(s);
      if (!r.ok) return notify(r.message, true);
      if (r.pane) tmux.jump(r.pane, !process.env.TMUX);
      return notify(r.message);
    }
    case "unpark": {
      const s = need(rest[0]);
      const r = core.reconnect(s);
      return r.error ? console.error(r.error) : console.log(`${core.displayName(s)} is back`);
    }
    case "plan": {
      const s = need(rest[0]);
      const a = db.latestArtifact(s.id, "plan");
      if (!a) return console.log("no plan captured for this session");
      return markdown(a.body);
    }
    case "pr": {
      const s = need(rest[0]);
      const a = db.latestArtifact(s.id, "pr");
      if (!a) return console.log("no PR preview captured for this session");
      const m = JSON.parse(a.meta ?? "{}");
      console.log(`${C.bold}${a.title}${C.reset}${m.draft ? `  ${C.dim}[draft]${C.reset}` : ""}`);
      console.log(`${C.dim}${m.head} → ${m.base}${m.repo ? ` · ${m.repo}` : ""} · ${m.stat ?? ""}${m.url ? ` · ${m.url}` : ""}${C.reset}\n`);
      if (m.commits?.length) console.log(`${m.commits.map((c: string) => `  ${C.yellow}${c.slice(0, 7)}${C.reset}${c.slice(7)}`).join("\n")}\n`);
      await markdown(a.body || "_no description_");
      return diff(a.diff ?? "");
    }
    case "screen": {
      const s = need(rest[0]);
      return console.log(core.screen(s) ?? "no terminal output available");
    }
    case "pick":
      return pick();
    case "reviews": {
      const { reviews } = await import("./reviews");
      return reviews(rest);
    }
    case "monitors": {
      const { monitors } = await import("./monitors");
      return monitors(rest);
    }
    case "mine": {
      const { mine } = await import("./mine");
      return mine(rest);
    }
    case "reins": {
      if (rest.includes("--toggle")) {
        // Coming from an agent's pane: ask reins (running or about to start) to select that session.
        const pane = process.env.TMUX_PANE;
        const from = pane ? db.liveSessions().find((s) => s.pane === pane) : undefined;
        if (from) db.putSetting("reins_focus", JSON.stringify({ id: from.id, at: Date.now() }));
        // The brief (b in reins) starts from when you last left reins.
        db.putSetting(tmux.toggleReins(`${self()} reins`) === "in" ? "reins_entered" : "reins_left", String(Date.now()));
        return;
      }
      const { reins } = await import("./reins");
      return reins();
    }
    case "help":
    case "--help":
    case "-h":
      return console.log(CHEATSHEET(C));
    case "serve": {
      const { values: v } = parseArgs({ args: rest, options: { port: { type: "string" } } });
      const { serve } = await import("./server");
      serve(Number(v.port ?? process.env.CARRIOT_PORT ?? 7777));
      mkdirSync(stateDir(), { recursive: true });
      await Bun.write(pidFile(), String(process.pid));
      const cleanup = () => {
        try {
          if (readFileSync(pidFile(), "utf8") === String(process.pid)) rmSync(pidFile());
        } catch {}
        process.exit(0);
      };
      process.on("SIGTERM", cleanup);
      process.on("SIGINT", cleanup);
      return;
    }
    case "stop": {
      if (!existsSync(pidFile())) return console.log("dashboard is not running");
      const pid = Number(readFileSync(pidFile(), "utf8"));
      try {
        process.kill(pid, "SIGTERM");
        console.log(`stopped dashboard (pid ${pid})`);
      } catch {
        console.log("dashboard was not running");
      }
      rmSync(pidFile(), { force: true });
      return;
    }
    case "open": {
      const port = process.env.CARRIOT_PORT ?? "7777";
      if (!(await ensureServer(port))) {
        console.error(`carriot: dashboard did not start; see ${join(stateDir(), "serve.log")}`);
        process.exit(1);
      }
      if (rest.includes("--server-only")) return;
      // No session named: the one running in the pane this was started from (⌘⇧O goes through tmux for that).
      const ref = rest.find((a) => !a.startsWith("--"));
      const pane = process.env.TMUX_PANE;
      const id = ref ? (core.resolve(ref)?.id ?? ref) : pane ? db.liveSessions().find((s) => s.pane === pane)?.id : undefined;
      const { appInstalled } = await import("./app");
      if (appInstalled()) {
        Bun.spawnSync(["open", id ? `carriot://focus/${id}` : "carriot://open"]);
        return;
      }
      const url = `http://127.0.0.1:${port}/${id ? `#${id}` : ""}`;
      const chrome = "/Applications/Google Chrome.app";
      const args = (await Bun.file(`${chrome}/Contents/Info.plist`).exists())
        ? ["open", "-na", "Google Chrome", "--args", `--app=${url}`]
        : ["open", url];
      Bun.spawnSync(args);
      return;
    }
    case "new": {
      const { values: v, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          bg: { type: "boolean" },
          here: { type: "boolean" },
          safe: { type: "boolean" },
          detach: { type: "boolean", short: "d" },
          cwd: { type: "string" },
          name: { type: "string" },
          category: { type: "string" },
        },
      });
      const category = v.category === undefined ? undefined : parseCategory(v.category);
      if (category === null) return notify(`not a category: ${v.category} (${CATEGORIES.join(", ")})`, true);
      const r = core.newAgent({
        category,
        prompt: positionals.join(" "),
        background: v.bg,
        cwd: v.cwd ?? (v.here ? undefined : CARRIOT_ROOT),
        name: v.name,
        skipPermissions: !v.safe,
        detach: v.detach,
      });
      // Detached starts usually come from another agent: answer on stdout too, with an exit code it can check.
      if (v.detach) {
        tmux.flash(`carriot: ${r.message}`, r.ok ? 3000 : 4000);
        if (!r.ok) {
          console.error(r.message);
          process.exit(1);
        }
        return console.log(`${r.message}${r.pane ? ` (pane ${r.pane})` : ""}`);
      }
      return notify(r.message, !r.ok);
    }
    case "scout": {
      // From anywhere: the scout in a popup, started when needed. From inside it the same key hides the popup; the scout
      // keeps running, conversation and all, until it is closed (prefix X, /exit, c in reins).
      const pane = process.env.TMUX_PANE;
      const scout = await import("./scout");
      const message = pane && tmux.isScout(pane) ? scout.hide() : scout.open(pane, null);
      return message ? notify(message) : undefined;
    }
    case "standing": {
      const standing = await import("./standing");
      let defined;
      try {
        defined = standing.loadConfig();
      } catch (err) {
        return notify((err as Error).message, true);
      }
      if (!rest[0]) {
        const where = { live: "running", dead: "ended", none: "not started" };
        return console.log(defined.map((d) => `${d.name.padEnd(24)} ${where[standing.status(d.name).kind]}`).join("\n"));
      }
      const wanted = defined.find((d) => d.name === rest[0]);
      if (!wanted) return notify(`no standing session '${rest[0]}' (defined: ${defined.map((d) => d.name).join(", ") || "none"})`, true);
      const error = standing.open(wanted, CARRIOT_ROOT);
      return error ? notify(error, true) : undefined;
    }
    case "app": {
      if (rest[0] !== "install") return notify("usage: carriot app install", true);
      const { installApp } = await import("./app");
      const path = installApp(process.env.CARRIOT_PORT ?? "7777");
      return console.log(`installed ${path}; carriot open (⌘⇧O) now opens it`);
    }
    case "alfred": {
      const a = await import("./alfred");
      const [sub, ...args] = rest;
      const items = (list: ReturnType<typeof a.sessionItems>) => console.log(JSON.stringify({ skipknowledge: true, items: list }));
      switch (sub) {
        case "sessions":
          return items(a.sessionItems(a.loadEntries(), args.join(" ")));
        case "go": {
          const message = a.go(args.join(" "), CARRIOT_ROOT, self());
          if (message) console.log(message);
          return;
        }
        case "act": {
          // What a selection of text does from anywhere (Alfred Universal Action): the same rules as the cs list's first row.
          const arg = a.actionFor(args.join(" "), a.loadEntries());
          if (!arg) return notify("no text selected", true);
          const message = a.go(arg, CARRIOT_ROOT, self());
          if (message) console.log(message);
          return;
        }
        case "install": {
          const path = a.buildWorkflow();
          if (!args.includes("--no-open")) Bun.spawnSync(["open", path]);
          return console.log(`built ${path}; Alfred offers to import it (cs lists sessions and starts one on a ticket)`);
        }
        default:
          return notify("usage: carriot alfred sessions [query] | go <arg> | act <text> | install [--no-open]", true);
      }
    }
    case "service": {
      // The Services menu item: right-click selected text, Services, Carriot: Act on Selection (runs `alfred act`).
      if (rest[0] !== "install") return notify("usage: carriot service install", true);
      const src = join(import.meta.dir, "../services/Carriot.workflow");
      const dst = join(process.env.HOME ?? "", "Library/Services/Carriot.workflow");
      mkdirSync(dirname(dst), { recursive: true });
      rmSync(dst, { recursive: true, force: true });
      const cp = Bun.spawnSync(["cp", "-R", src, dst], { stderr: "pipe" });
      if (cp.exitCode !== 0) return notify(`could not copy the service: ${cp.stderr.toString().trim()}`, true);
      Bun.spawnSync(["/System/Library/CoreServices/pbs", "-update"]);
      return console.log(`installed ${dst}; turn it on in System Settings → Keyboard → Keyboard Shortcuts → Services → Text ("Carriot: Act on Selection")`);
    }
    case "writeup": {
      const { writeup } = await import("./scout");
      const i = rest.indexOf("--hours");
      const r = await writeup(i >= 0 ? Number(rest[i + 1]) || 24 : 24);
      if (!r) return notify("the scout could not write it up", true);
      return markdown(r.text);
    }
    case "watch": {
      const { watch } = await import("./watch");
      return watch();
    }
    case "prs": {
      const { refreshAll } = await import("./watch");
      const { prBadge } = await import("./work");
      const r = await refreshAll();
      for (const s of core.sorted()) {
        const w = db.getWork(s.id);
        const pr = w?.pr ? JSON.parse(w.pr) : null;
        if (!w?.ticket && !pr) continue;
        const t = w?.ticket ? db.getTicket(w.ticket) : null;
        console.log(
          `${core.displayName(s).padEnd(28)} ${(w?.ticket ?? "").padEnd(12)} ${(pr ? prBadge(pr).text : "no PR").padEnd(22)} ${s.attention ? `${C.red}${s.attention}${C.reset}` : ""}${t?.title ? ` ${C.dim}${t.title}${C.reset}` : ""}`,
        );
      }
      return console.log(`${C.dim}checked ${r.checked} sessions${r.flagged.length ? `; flagged ${r.flagged.map((f) => `${f.name} (${f.reason})`).join(", ")}` : ""}${C.reset}`);
    }
    case "prune":
      return core.reconcile();
    default:
      usage();
  }
}

try {
  await main();
} catch (err) {
  // A hook must never break the agent it observes.
  if (process.argv[2] === "hook") {
    core.logError(err);
    process.exit(0);
  }
  throw err;
}
