import type { TmuxInfo } from "./db";
import { COLOUR } from "./palette";
import { isStale, needsYou, type SessionRow } from "./types";

/**
 * Without a UTF-8 locale (processes WezTerm or macOS start, such as the dashboard or a notification click) tmux
 * prints tabs and non-ASCII as "_", which garbles every tab-separated listing. Force one when none is set.
 */
const TMUX_ENV = /utf-?8/i.test(process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || "")
  ? process.env
  : { ...process.env, LC_CTYPE: "en_US.UTF-8" };

function tmux(...args: string[]): string | null {
  try {
    const p = Bun.spawnSync(["tmux", ...args], { stdout: "pipe", stderr: "ignore", env: TMUX_ENV });
    return p.exitCode === 0 ? p.stdout.toString().trimEnd() : null;
  } catch {
    return null;
  }
}

export function paneInfo(pane: string): TmuxInfo {
  const out = tmux("display-message", "-p", "-t", pane, "#{window_id}\t#{session_name}:#{window_index}\t#{window_name}\t#{pid}");
  if (!out) return {};
  const [windowId, target, name, server] = out.split("\t");
  // tmux answers with empty fields rather than an error for a pane that no longer exists.
  return windowId ? { windowId, target, name, server } : {};
}

export interface PaneInfo extends TmuxInfo {
  session: string;
  attach?: string;
  /** Only pane in its window. */
  alone?: boolean;
  command?: string;
}

/** Every pane on the server with its current placement; null when tmux is unreachable. */
export function panes(): Map<string, PaneInfo> | null {
  const out = tmux(
    "list-panes",
    "-a",
    "-F",
    "#{pane_id}\t#{window_id}\t#{session_name}\t#{session_name}:#{window_index}\t#{window_name}\t#{@carriot_attach}\t#{pid}\t#{window_panes}\t#{pane_current_command}",
  );
  if (out === null) return null;
  const map = new Map<string, PaneInfo>();
  for (const line of out.split("\n").filter(Boolean)) {
    const [pane, windowId, session, target, name, attach, server, windowPanes, command] = line.split("\t");
    map.set(pane, {
      windowId,
      session,
      target,
      name,
      attach: attach || undefined,
      server,
      alone: windowPanes === "1",
      command,
    });
  }
  return map;
}

/**
 * A tmux server a session was recorded under no longer exists: its process is gone, or the pid now belongs to
 * something that is not tmux (after a reboot pids get reused).
 */
export function serverGone(pid: string): boolean {
  try {
    process.kill(Number(pid), 0);
  } catch {
    return true;
  }
  const p = Bun.spawnSync(["ps", "-o", "comm=", "-p", pid], { stdout: "pipe", stderr: "ignore" });
  return !/tmux/.test(p.stdout.toString());
}

/** PID of the running tmux server, or null when tmux is not reachable. */
export function serverPid(): string | null {
  return tmux("display-message", "-p", "#{pid}") || null;
}

export const SHELLS = new Set(["zsh", "bash", "fish", "sh", "-zsh", "-bash"]);

/**
 * A window tmux-resurrect brought back after a restart: same name, a single pane sitting at a shell, not used by
 * any live session. Resuming into it avoids a duplicate window next to the empty restored one.
 */
export function restoredShell(name: string, taken: Set<string>, session?: string): string | null {
  const candidates = [...(panes() ?? [])].filter(
    ([pane, info]) => info.name === name && info.alone && SHELLS.has(info.command ?? "") && !taken.has(pane),
  );
  // Prefer the tmux session it lived in (the park session included), then any other one.
  return (candidates.find(([, info]) => info.session === session) ?? candidates.find(([, info]) => info.session !== PARK))?.[0] ?? null;
}

/** Replaces whatever runs in a pane with `command`, keeping the window where it is. */
export function respawn(pane: string, cwd: string, command: string): boolean {
  return tmux("respawn-pane", "-k", "-t", pane, "-c", cwd, command) !== null;
}

/** Hidden tmux session that holds parked agents; it disappears on its own when its last window leaves. */
export const PARK = process.env.CARRIOT_PARK_SESSION ?? "carriot-parked";

/** Reins runs in its own tmux session, apart from the sessions agents live in. */
export const REINS = process.env.CARRIOT_REINS_SESSION ?? "carriot-reins";

/** The carriot session you work from: where the Alfred workflow puts the agents it starts. */
export const HOME_SESSION = process.env.CARRIOT_HOME_SESSION ?? "carriot";

/**
 * Long-lived sessions you keep open apart from the rest (the review queue, the monitor overview) live in their own
 * tmux session, so they stay out of the way of the sessions you check on all day.
 */
export const STANDING = process.env.CARRIOT_STANDING_SESSION ?? "carriot-standing";

/** The scout runs in a tmux session of its own and shows up in a popup; hiding the popup leaves it running. */
export const SCOUT = process.env.CARRIOT_SCOUT_SESSION ?? "carriot-scout";

/** carriot's own sessions: nothing an agent needs (new windows, unparked ones) is ever placed in them. */
const OWN = new Set([PARK, REINS, STANDING, SCOUT]);

export const isParked = (target: string | null | undefined) => !!target && target.startsWith(`${PARK}:`);

/** Session of the client running this process (the pane carriot was started from), if any. */
/**
 * The session things should land in: the pane's own session, or, from reins or the park, the one the client was on
 * before switching there.
 */
function currentSession(): string | null {
  const pane = process.env.TMUX_PANE;
  if (!pane) return null;
  const s = tmux("display-message", "-p", "-t", pane, "#{session_name}");
  if (s && !OWN.has(s)) return s;
  const last = tmux("display-message", "-p", "#{client_last_session}");
  return last && !OWN.has(last) && tmux("has-session", "-t", `=${last}`) !== null ? last : null;
}

function fallbackSession(): string | null {
  const all = tmux("list-sessions", "-F", "#{session_name}");
  return all?.split("\n").find((x) => x && !OWN.has(x)) ?? null;
}

/** Moves a pane out of sight into the park session. A pane that shares its window leaves alone. */
export function park(pane: string): boolean {
  const out = tmux("display-message", "-p", "-t", pane, "#{session_name}\t#{window_id}\t#{window_panes}");
  if (!out) return false;
  const [session, windowId, count] = out.split("\t");
  if (session === PARK) return true;
  let placeholder: string | null = null;
  if (tmux("has-session", "-t", `=${PARK}`) === null)
    placeholder = tmux("new-session", "-d", "-s", PARK, "-n", PARK, "-P", "-F", "#{window_id}");
  const moved =
    Number(count) > 1
      ? tmux("break-pane", "-d", "-s", pane, "-t", `=${PARK}:`)
      : tmux("move-window", "-d", "-s", windowId, "-t", `=${PARK}:`);
  if (placeholder) tmux("kill-window", "-t", placeholder);
  if (moved === null) return false;
  tmux("set-option", "-w", "-t", pane, "@carriot_origin", session);
  return true;
}

/** Brings a parked pane's window back into the current tmux session (or where it came from). */
export function unpark(pane: string): boolean {
  const windowId = tmux("display-message", "-p", "-t", pane, "#{window_id}");
  if (!windowId) return false;
  const origin = tmux("show-options", "-wqv", "-t", pane, "@carriot_origin");
  const dest = currentSession() ?? (origin && tmux("has-session", "-t", `=${origin}`) !== null ? origin : null) ?? fallbackSession();
  if (!dest) return false;
  if (tmux("move-window", "-s", windowId, "-t", `=${dest}:`) === null) return false;
  tmux("set-option", "-w", "-u", "-t", pane, "@carriot_origin");
  return true;
}

/** Window running `claude attach` for a background session: reuses an open one, else creates it. Returns its pane. */
export function openAttach(sessionId: string, name: string, cwd: string | null): string | null {
  for (const [pane, info] of panes() ?? []) if (info.attach === sessionId) return pane;
  const dest = currentSession() ?? fallbackSession();
  const claude = Bun.which("claude") ?? "claude";
  if (!dest) return null;
  const out = tmux(
    "new-window",
    "-d",
    "-P",
    "-F",
    "#{pane_id}\t#{window_id}",
    "-t",
    `=${dest}:`,
    "-n",
    name.slice(0, 30),
    ...(cwd ? ["-c", cwd] : []),
    `${claude} attach ${sessionId.slice(0, 8)}`,
  );
  if (!out) return null;
  const [pane, windowId] = out.split("\t");
  tmux("set-option", "-w", "-t", windowId, "@carriot_attach", sessionId);
  return pane;
}

/** Kills a pane (closing its window when it was the last one). For an attach window the background session keeps running. */
export function detach(pane: string): boolean {
  return tmux("kill-pane", "-t", pane) !== null;
}

const BADGE: Record<string, string> = {
  blocked: `#[fg=colour${COLOUR.blocked},bold]●`,
  waiting: `#[fg=colour${COLOUR.waiting}]●`,
  planning: `#[fg=colour${COLOUR.planning}]●`,
  working: `#[fg=colour${COLOUR.working}]●`,
  idle: `#[fg=colour${COLOUR.idle}]○`,
};

/** Worst state across the window's active agents (grey when all are idle), as a pre-rendered badge in the @carriot_badge window option. */
export function paintWindow(windowId: string, all: SessionRow[]) {
  // Idle sessions only count when the window has nothing active.
  const sessions = all.filter((s) => !isStale(s));
  let kind = all.length && !sessions.length ? "idle" : "";
  if (sessions.some(needsYou)) kind = "blocked";
  else if (sessions.some((s) => s.state === "waiting")) kind = "waiting";
  else if (sessions.some((s) => s.state === "working" && s.mode === "plan")) kind = "planning";
  else if (sessions.some((s) => s.state === "working")) kind = "working";
  if (kind) tmux("set-option", "-w", "-t", windowId, "@carriot_badge", BADGE[kind]);
  else tmux("set-option", "-w", "-u", "-t", windowId, "@carriot_badge");
}

/** The pane is what someone sees: active pane of the active window of a session with a client attached. */
export function paneOnScreen(pane: string): boolean {
  return tmux("display-message", "-p", "-t", pane, "#{session_attached} #{window_active} #{pane_active}")?.match(/^([1-9]\d*) 1 1$/) != null;
}

export function jump(pane: string, focusTerminal: boolean) {
  tmux("switch-client", "-t", pane);
  tmux("select-window", "-t", pane);
  tmux("select-pane", "-t", pane);
  if (focusTerminal) activateTerminal();
}

/** Brings the terminal app forward, for jumps that start outside it (Alfred, the dashboard, notifications). */
export function activateTerminal() {
  const app = process.env.CARRIOT_TERMINAL_APP ?? "WezTerm";
  Bun.spawnSync(["osascript", "-e", `tell application "${app}" to activate`], { stdout: "ignore", stderr: "ignore" });
}

/** Recent pane text; `escapes` keeps the SGR colour/attribute sequences tmux otherwise strips. */
export function capture(pane: string, lines = 80, escapes = false): string | null {
  return tmux("capture-pane", "-p", "-J", ...(escapes ? ["-e"] : []), "-t", pane, "-S", `-${lines}`);
}

export function sendText(pane: string, text: string, opts: { escapeFirst?: boolean } = {}): boolean {
  if (opts.escapeFirst) {
    if (tmux("send-keys", "-t", pane, "Escape") === null) return false;
    Bun.sleepSync(400);
  }
  if (text.includes("\n")) {
    // Bracketed paste keeps a multi-line message in one prompt instead of submitting it line by line.
    const buffer = `carriot-${process.pid}`;
    const load = Bun.spawnSync(["tmux", "load-buffer", "-b", buffer, "-"], {
      stdin: new TextEncoder().encode(text),
      stderr: "ignore",
      env: TMUX_ENV,
    });
    if (load.exitCode !== 0 || tmux("paste-buffer", "-p", "-d", "-b", buffer, "-t", pane) === null) return false;
    Bun.sleepSync(150);
  } else if (tmux("send-keys", "-t", pane, "-l", text) === null) return false;
  return tmux("send-keys", "-t", pane, "Enter") !== null;
}

/** Opens a window right after the current one (or in the first session outside tmux) and selects it. */
export function newWindow(opts: {
  cwd?: string;
  name: string;
  command?: string;
  session?: string;
  /** Always open in this session, whichever pane started this; the session is created when it does not exist. */
  pin?: string;
  detach?: boolean;
}): string | null {
  const pane = process.env.TMUX_PANE;
  const cwd = opts.cwd ?? (pane ? tmux("display-message", "-p", "-t", pane, "#{pane_current_path}") : null);
  const tail = [...(cwd ? ["-c", cwd] : []), ...(opts.command ? [opts.command] : [])];
  // A pinned session that does not exist yet: create it, its first window being the new one.
  if (opts.pin && tmux("has-session", "-t", `=${opts.pin}`) === null)
    return tmux("new-session", "-d", "-s", opts.pin, "-n", opts.name, "-P", "-F", "#{pane_id}", ...tail);
  // Next to the current window, unless that is reins or the park; then in the session you came from.
  const own = pane ? OWN.has(tmux("display-message", "-p", "-t", pane, "#{session_name}") ?? "") : false;
  const window = pane && !own ? tmux("display-message", "-p", "-t", pane, "#{window_id}") : null;
  // Without a pane to sit next to (a tmux hook), go back to the session it came from.
  const home = opts.session && tmux("has-session", "-t", `=${opts.session}`) !== null ? opts.session : null;
  const placement = opts.pin
    ? ["-t", `=${opts.pin}:`]
    : window
      ? ["-a", "-t", window]
      : home && !pane
        ? ["-d", "-t", `=${home}:`]
        : ["-t", `=${currentSession() ?? home ?? fallbackSession() ?? ""}:`];
  // Detached: open it without switching the client away from the window you are in.
  if (opts.detach && !placement.includes("-d")) placement.unshift("-d");
  return tmux("new-window", "-P", "-F", "#{pane_id}", ...placement, "-n", opts.name, ...tail);
}

/** Brief status-line message on the attached client (no output view to dismiss). */
export function flash(message: string, ms: number): boolean {
  const pane = process.env.TMUX_PANE;
  return tmux("display-message", "-d", String(ms), ...(pane ? ["-t", pane] : []), message) !== null;
}

/** The pane running the scout; null when it is not running. */
export function scoutPane(): string | null {
  const out = tmux("list-panes", "-s", "-t", `=${SCOUT}`, "-F", "#{pane_id}\t#{@carriot_scout}");
  if (out === null) return null;
  const [pane, mark] = out.split("\n")[0].split("\t");
  if (pane && mark === "1") return pane;
  // A tmux restore brings the session back without its mark and without the scout in it: clear it away.
  tmux("kill-session", "-t", `=${SCOUT}`);
  return null;
}

/** Starts the scout's tmux session, running `command`; returns its pane. The session ends when the scout exits. */
export function startScout(opts: { cwd: string; command: string }): string | null {
  const id = tmux("new-session", "-d", "-s", SCOUT, "-n", "scout", "-c", opts.cwd, "-P", "-F", "#{pane_id}", opts.command);
  if (!id) return null;
  // Session options, set through the pane: set-option does not take a bare "=session" target.
  tmux("set-option", "-t", id, "@carriot_scout", "1");
  tmux("set-option", "-t", id, "status", "off");
  // When the scout exits, the popup's client must detach (closing the popup), not switch to another session inside it.
  tmux("set-option", "-t", id, "detach-on-destroy", "on");
  return id;
}

export const isScout = (pane: string) => tmux("display-message", "-p", "-t", pane, "#{session_name}") === SCOUT;

/** The client looking at `pane`'s session (the most recently active one), else the most recently active client. */
function clientOf(pane?: string): string | null {
  const session = pane ? tmux("display-message", "-p", "-t", pane, "#{session_name}") : null;
  const list = (target: string[]) =>
    (tmux("list-clients", ...target, "-F", "#{client_activity}\t#{client_name}") ?? "")
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split("\t"))
      .sort((a, b) => Number(b[0]) - Number(a[0]))[0]?.[1];
  return (session ? list(["-t", `=${session}`]) : undefined) ?? list([]) ?? null;
}

/**
 * Shows the scout in a popup on the client looking at `from`. The popup attaches a client of its own to the scout's
 * session, so detaching it (hideScout, prefix d) closes the popup and leaves the scout running.
 */
export function showScout(from: string | undefined, size: { width: string; height: string }): boolean {
  const client = clientOf(from);
  const socket = tmux("display-message", "-p", "#{socket_path}");
  if (!client || !socket) return false;
  const attach = `env -u TMUX tmux -S '${socket.replaceAll("'", `'\\''`)}' attach-session -t '=${SCOUT}'`;
  try {
    // display-popup only returns once the popup closes: leave it running so the key binding or reins does not wait.
    Bun.spawn(
      ["tmux", "display-popup", "-c", client, "-E", "-w", size.width, "-h", size.height, "-T", " scout · prefix S hides it ", attach],
      { stdio: ["ignore", "ignore", "ignore"], env: TMUX_ENV },
    ).unref();
    return true;
  } catch {
    return false;
  }
}

/** Runs `command` in a popup on the client looking at `from`; returns at once, without waiting for the popup to close. */
export function popup(from: string | undefined, command: string, title: string): boolean {
  const client = clientOf(from);
  if (!client) return false;
  try {
    Bun.spawn(["tmux", "display-popup", "-c", client, "-E", "-w", "90%", "-h", "80%", "-T", ` ${title} `, command], {
      stdio: ["ignore", "ignore", "ignore"],
      env: TMUX_ENV,
    }).unref();
    return true;
  } catch {
    return false;
  }
}

/** Closes every popup showing the scout; the scout keeps running. */
export function hideScout(): boolean {
  return tmux("detach-client", "-s", `=${SCOUT}`) !== null;
}

/** Ends the scout and its conversation. */
export function killScout(): boolean {
  return tmux("kill-session", "-t", `=${SCOUT}`) !== null;
}

export function killPane(pane: string): boolean {
  return tmux("kill-pane", "-t", pane) !== null;
}

/** Types `text` into a pane without submitting it. */
export function typeText(pane: string, text: string): boolean {
  return tmux("send-keys", "-t", pane, "-l", text) !== null;
}

/** Goes back to the tmux session the client was on before the current one. */
export function switchBack() {
  if (tmux("switch-client", "-l") === null) {
    const other = fallbackSession();
    if (other) tmux("switch-client", "-t", `=${other}`);
  }
}

export interface StandingPane {
  pane: string;
  window: string;
  /** Name of the standing session this window was opened for (@carriot_standing); empty after a tmux restore. */
  mark: string;
  command: string;
}

/** Every pane in the standing tmux session; empty when it does not exist. */
export function standingPanes(): StandingPane[] {
  const out = tmux("list-panes", "-s", "-t", `=${STANDING}`, "-F", "#{pane_id}\t#{window_name}\t#{@carriot_standing}\t#{pane_current_command}");
  return (out ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [pane, window, mark, command] = line.split("\t");
      return { pane, window, mark: mark ?? "", command: command ?? "" };
    });
}

/** Marks a pane's window as the home of standing session `name`, so renaming the window does not lose it. */
export function markStanding(pane: string, name: string) {
  tmux("set-option", "-w", "-t", pane, "@carriot_standing", name);
}

/**
 * Toggles reins: from any session, switch to the reins session (starting it with `command` if needed); from reins,
 * switch back to the session you came from.
 */
export function toggleReins(command: string): "in" | "out" {
  const pane = process.env.TMUX_PANE;
  const here = pane ? tmux("display-message", "-p", "-t", pane, "#{session_name}") : null;
  if (here === REINS) {
    switchBack();
    return "out";
  }
  ensureReins(command);
  tmux("switch-client", "-t", `=${REINS}`);
  return "in";
}

/** Starts the reins session with `command` when it is not running. */
export function ensureReins(command: string) {
  if (tmux("has-session", "-t", `=${REINS}`) === null) tmux("new-session", "-d", "-s", REINS, "-n", "reins", command);
}
