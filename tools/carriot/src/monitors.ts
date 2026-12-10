import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { alertPrompt } from "./alfred";
import * as core from "./core";
import * as db from "./db";
import { A, clip, pad, popup as listPopup, say } from "./listpopup";
import * as tmux from "./tmux";

/**
 * The triggering, unmuted monitors of your Datadog search, as a view that refreshes by itself: `carriot monitors`
 * opens it in a popup (prefix W). The list comes from Datadog's API when API and application keys are available, and
 * otherwise from a headless Claude call through the Datadog MCP you are already logged in to. It lives in carriot's
 * database, which the watcher refreshes, so the popup opens on the last list at once. Enter jumps to the session
 * looking into a monitor, or starts one; ctrl-o opens it in Datadog.
 */

export interface Monitor {
  id: number;
  name: string;
  /** Alert, Warn, No Data, ... */
  status: string;
  /** 1 (most urgent) to 5. */
  priority: number | null;
  tags: string[];
  /** When it last triggered (ms), when the source says. */
  since: number | null;
}

// --- config -------------------------------------------------------------------------------------------------------

/** Local, untracked file (the search holds team names): `{ "url": "<your Datadog monitor list link>" }`. */
export const CONFIG_PATH = process.env.CARRIOT_MONITORS_CONFIG ?? join(homedir(), ".config/carriot/monitors.json");

const DEFAULT_MCP = "https://mcp.datadoghq.com/v1/mcp";
const DEFAULT_MODEL = process.env.CARRIOT_MONITORS_MODEL ?? process.env.CARRIOT_SCOUT_MODEL ?? "deepseek/deepseek-v4.1-flash";

export interface Config {
  /** Datadog host the links point to (it may carry an organisation subdomain). */
  host: string;
  /** Monitor search query, the `q` of the monitor list link. */
  query: string;
  mcpUrl: string;
  model: string;
}

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** `url` is the monitor list link as the browser shows it; `host` and `query` can be given instead of it. */
export function parseConfig(source: string): Config {
  let raw: any;
  try {
    raw = JSON.parse(source);
  } catch {
    throw new Error("not valid JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("expected an object");
  let host = text(raw.host);
  let query = text(raw.query);
  if (text(raw.url)) {
    try {
      const u = new URL(text(raw.url));
      host ||= u.host;
      query ||= u.searchParams.get("q")?.trim() ?? "";
    } catch {
      throw new Error("url is not a link");
    }
  }
  if (!host) throw new Error("needs a url (your Datadog monitor list link) or a host");
  if (!query) throw new Error("needs a search: the q parameter of that link has none, so add a query");
  return { host, query, mcpUrl: text(raw.mcpUrl) || process.env.CARRIOT_MONITORS_MCP_URL || DEFAULT_MCP, model: text(raw.model) || DEFAULT_MODEL };
}

export function loadConfig(path = CONFIG_PATH): Config {
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch {
    throw new Error(`no monitors configured: create ${path} with {"url": "<your Datadog monitor list link>"}`);
  }
  try {
    return parseConfig(source);
  } catch (err) {
    throw new Error(`${path}: ${(err as Error).message}`);
  }
}

export const configured = () => existsSync(CONFIG_PATH);

/** The search to run: yours, limited to monitors that are not muted. */
export const searchQuery = (c: Config) => `(${c.query}) AND muted:false`;

export const monitorUrl = (c: Config, id: number) => `https://${c.host}/monitors/${id}`;

// --- Datadog API --------------------------------------------------------------------------------------------------

export interface Creds {
  api: string;
  app: string;
  site: string;
}

/** The Datadog site (where the API lives) a link's host belongs to; organisation subdomains are not part of it. */
export function siteOf(host: string): string {
  return host.match(/(?:^|\.)((?:us3|us5|ap1|ap2)\.datadoghq\.com|datadoghq\.com|datadoghq\.eu|ddog-gov\.com)$/)?.[1] ?? "datadoghq.com";
}

function keychain(service: string): string | null {
  try {
    const p = Bun.spawnSync(["security", "find-generic-password", "-s", service, "-w"], { stdout: "pipe", stderr: "ignore" });
    return p.exitCode === 0 ? p.stdout.toString().trim() || null : null;
  } catch {
    return null;
  }
}

/** API and application keys from DD_API_KEY / DD_APP_KEY, or the keychain items carriot-datadog-api / carriot-datadog-app. */
export function credentials(c: Config, env: Record<string, string | undefined> = process.env, read = keychain): Creds | null {
  const api = env.DD_API_KEY || read("carriot-datadog-api");
  const app = env.DD_APP_KEY || read("carriot-datadog-app");
  return api && app ? { api, app, site: env.DD_SITE || siteOf(c.host) } : null;
}

const PRIORITY = (v: unknown) => (Number.isFinite(Number(v)) && v !== null && v !== "" && Number(v) > 0 ? Number(v) : null);

/** Monitors from a `/api/v1/monitor/search` answer. */
export function fromApi(list: any[]): Monitor[] {
  return list
    .filter((m) => m && Number.isFinite(Number(m.id)))
    .map((m) => ({
      id: Number(m.id),
      name: String(m.name ?? ""),
      status: String(m.status ?? m.overall_state ?? "Unknown"),
      priority: PRIORITY(m.priority),
      tags: Array.isArray(m.tags) ? m.tags.map(String) : [],
      since: Number(m.last_triggered_ts) > 0 ? (Number(m.last_triggered_ts) < 1e12 ? Number(m.last_triggered_ts) * 1000 : Number(m.last_triggered_ts)) : null,
    }));
}

async function fetchApi(c: Config, k: Creds): Promise<Monitor[]> {
  const out: Monitor[] = [];
  for (let page = 0; page < 10; page++) {
    const params = new URLSearchParams({ query: searchQuery(c), per_page: "100", page: String(page) });
    const res = await fetch(`https://api.${k.site}/api/v1/monitor/search?${params}`, {
      headers: { "DD-API-KEY": k.api, "DD-APPLICATION-KEY": k.app },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`the Datadog API answered ${res.status}${res.status === 403 ? " (does the application key have monitors_read?)" : ""}`);
    const found = ((await res.json()) as any).monitors ?? [];
    out.push(...fromApi(found));
    if (found.length < 100) break;
  }
  return out;
}

// --- headless Claude through the Datadog MCP ----------------------------------------------------------------------

const DIR = join(dirname(db.DB_PATH), "monitors");

/**
 * Monitors from Claude's answer: a JSON array, possibly in a code fence or after a sentence. An empty array is a
 * valid answer (nothing is triggering); `{"error": …}` and anything unreadable are not.
 */
export function parseMonitors(answer: string): Monitor[] | null {
  const start = answer.indexOf("[");
  const end = answer.lastIndexOf("]");
  if (start < 0 || end < start) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(answer.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  return raw
    .filter((m: any) => m && Number.isFinite(Number(m.id)) && typeof m.name === "string")
    .map((m: any) => ({
      id: Number(m.id),
      name: m.name,
      status: String(m.status ?? "Unknown"),
      priority: PRIORITY(m.priority),
      tags: Array.isArray(m.tags) ? m.tags.map(String) : [],
      since: Number.isFinite(Date.parse(m.since)) ? Date.parse(m.since) : null,
    }));
}

export const mcpPrompt = (c: Config) => `Call the search_datadog_monitors tool exactly once with query set to the text below (verbatim), sort "status", include_tags ["team:*","service:*"] and max_tokens 20000.
Then reply with ONLY a JSON array (no prose, no code fence) with one object per monitor: {"id": number, "name": string, "status": string, "priority": number|null, "tags": string[], "since": string|null}. "since" is when it last triggered or changed status, ISO 8601, only if the tool shows it.
If the tool fails or you cannot call it, reply with {"error": "<why>"} instead.

Query:
${searchQuery(c)}`;

/** One headless run limited to the monitor search of the Datadog MCP; your other MCP servers and all other tools stay out. */
async function fetchMcp(c: Config): Promise<Monitor[]> {
  mkdirSync(DIR, { recursive: true });
  const args = [
    "claude", "--model", c.model, "--setting-sources", "user", "--no-session-persistence",
    "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: { datadog: { type: "http", url: c.mcpUrl } } }),
    "--tools", "", "--allowedTools", "mcp__datadog__search_datadog_monitors", "--permission-mode", "dontAsk",
    "--system-prompt", "You fetch monitor data with one tool call and answer in JSON only.",
    "-p",
  ];
  const p = Bun.spawn(args, { cwd: DIR, stdin: new TextEncoder().encode(mcpPrompt(c)), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => p.kill(), 180_000);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  if (code !== 0) throw new Error(`headless Claude failed (exit ${code})${err.trim() ? `: ${clip(err.trim().split("\n").pop() ?? "", 120)}` : ""}`);
  const found = parseMonitors(out);
  if (!found) {
    const why = out.match(/"error"\s*:\s*"([^"]*)"/)?.[1];
    throw new Error(why ? `Claude could not read Datadog: ${clip(why, 120)}` : "could not read the monitors from Claude's answer");
  }
  return found;
}

// --- cache --------------------------------------------------------------------------------------------------------

export type Source = "api" | "mcp";

/** How old the list may be before it is fetched again: cheap through the API, slow and paid through Claude. */
const freshMs = () =>
  process.env.CARRIOT_MONITORS_FRESH_SECONDS ? Number(process.env.CARRIOT_MONITORS_FRESH_SECONDS) * 1000 : db.getSetting("monitors_source") === "api" ? 60_000 : 600_000;

export function cachedMonitors(): Monitor[] {
  return db.getMonitors().flatMap((raw) => {
    try {
      return [JSON.parse(raw) as Monitor];
    } catch {
      return [];
    }
  });
}

const fetchedAt = () => Number(db.getSetting("monitors_fetched") ?? 0);
const isRefreshing = () => Date.now() - Number(db.getSetting("monitors_refreshing") ?? 0) < 240_000;

/** A fresh look at Datadog, kept in the database for everything else to read. A failure leaves the last list in place. */
export async function refresh(): Promise<{ ok: true; count: number } | { ok: false; error: string }> {
  db.putSetting("monitors_refreshing", String(Date.now()));
  try {
    const c = loadConfig();
    const keys = credentials(c);
    const monitors = keys ? await fetchApi(c, keys) : await fetchMcp(c);
    db.putMonitors(monitors.map((m) => ({ key: String(m.id), data: JSON.stringify(m) })));
    db.putSetting("monitors_source", keys ? "api" : "mcp");
    db.putSetting("monitors_fetched", String(Date.now()));
    db.putSetting("monitors_error", "");
    return { ok: true, count: monitors.length };
  } catch (err) {
    const error = (err as Error).message;
    db.putSetting("monitors_error", error);
    return { ok: false, error };
  } finally {
    db.putSetting("monitors_refreshing", "0");
  }
}

/**
 * Automatic refresh (the watcher, and the popup opening on a stale list) is on unless turned off. It only covers the
 * automatic path: ctrl-r and `carriot monitors refresh` always fetch.
 */
export const autoOn = () => db.getSetting("monitors_auto") !== "0";
export const setAuto = (on: boolean) => db.putSetting("monitors_auto", on ? "1" : "0");

/** Fetches unless the list is fresh; when another process (the watcher) is already fetching, waits for it instead. */
export async function ensureFresh(force = false) {
  if (!force && !autoOn()) return;
  const young = () => Date.now() - fetchedAt() < (force ? 5_000 : freshMs());
  if (!force && young()) return;
  for (let waited = 0; isRefreshing() && waited < 200_000; waited += 250) await Bun.sleep(250);
  if (!young()) await refresh();
}

// --- sorting, sessions --------------------------------------------------------------------------------------------

const SEVERITY: Record<string, number> = { alert: 0, warn: 1, "no data": 2 };
const severity = (m: Monitor) => SEVERITY[m.status.toLowerCase()] ?? 3;

/** Most urgent first: priority, then how bad the status is, then by name. */
export function sortMonitors(list: Monitor[]): Monitor[] {
  return [...list].sort((a, b) => (a.priority ?? 9) - (b.priority ?? 9) || severity(a) - severity(b) || a.name.localeCompare(b.name));
}

export interface SessionRef {
  id: string;
  name: string;
  state: string;
  prompt: string | null;
}

/** The session looking into a monitor: the one started for it (named `alert-<id>`), else one whose prompt links it. */
export function sessionFor(id: number, sessions: SessionRef[]): SessionRef | undefined {
  return (
    sessions.find((s) => s.name === `alert-${id}`) ??
    sessions.find((s) => new RegExp(`/monitors(?:/|#)${id}\\b`).test(s.prompt ?? ""))
  );
}

export function liveRefs(): SessionRef[] {
  return core.sorted().map((s) => ({ id: s.id, name: core.displayName(s), state: s.state, prompt: s.last_prompt }));
}

// --- rendering ----------------------------------------------------------------------------------------------------

const hubRoot = () => process.env.CARRIOT_NEW_CWD ?? join(import.meta.dir, "../../..");

const PRIORITY_COLOUR = ["", A.red + A.bold, A.red, A.amber, A.dim, A.dim];
const statusColour = (m: Monitor) => (severity(m) === 0 ? A.red : severity(m) === 1 ? A.amber : A.dim);
const owners = (m: Monitor) =>
  m.tags.filter((t) => /^(team|service):/.test(t)).map((t) => t.slice(t.indexOf(":") + 1)).join(" ");

/** One list row: priority, status, the session on it, the name and who owns it. */
export function row(m: Monitor, session?: SessionRef): string {
  const p = m.priority ? `${PRIORITY_COLOUR[m.priority] ?? A.dim}P${m.priority}${A.reset}` : `${A.dim}P-${A.reset}`;
  const where = session ? `${A.blue}→ ${clip(session.name, 22)}${A.reset}` : `${A.dim}no session${A.reset}`;
  return `${statusColour(m)}●${A.reset} ${p} ${statusColour(m)}${pad(m.status, 7)}${A.reset} ${pad(where, 26)} ${pad(clip(m.name, 70), 70)} ${A.dim}${owners(m)}${A.reset}`;
}

export function preview(m: Monitor, c: Config, session?: SessionRef): string {
  const lines = [
    `${A.bold}${m.name}${A.reset}`,
    `${statusColour(m)}${m.status}${A.reset}${m.priority ? ` · P${m.priority}` : ""}${m.since ? ` · triggered ${core.ago(m.since)} ago` : ""}`,
    `${A.dim}${monitorUrl(c, m.id)}${A.reset}`,
    "",
    session ? `${A.blue}session ${session.name}${A.reset} ${A.dim}(${session.state}), enter jumps to it${A.reset}` : `${A.dim}no session on this monitor: enter starts an investigation (read-only)${A.reset}`,
  ];
  if (m.tags.length) lines.push("", `${A.bold}Tags${A.reset}`, ...m.tags.map((t) => `  ${A.dim}${t}${A.reset}`));
  return lines.join("\n");
}

function statusLine(refreshing: boolean): string {
  const at = fetchedAt();
  const error = db.getSetting("monitors_error");
  const via = db.getSetting("monitors_source") === "api" ? "Datadog API" : "the Datadog MCP";
  const age = at ? `updated ${core.ago(at)} ago via ${via}` : "not fetched yet";
  const off = autoOn() ? "" : ` · ${A.amber}auto-refresh off${A.reset}${A.dim}`;
  return `\t${A.dim}${age}${refreshing ? " · refreshing…" : ""}${off}${A.reset}${error ? ` ${A.red}· last refresh failed: ${error}${A.reset}` : ""}`;
}

const fzfRow = (m: Monitor, refs: SessionRef[]) => `${m.id}\t${row(m, sessionFor(m.id, refs))}`;

function listing(refreshing: boolean): string {
  const refs = liveRefs();
  return [statusLine(refreshing), ...sortMonitors(cachedMonitors()).map((m) => fzfRow(m, refs))].join("\n");
}

// --- command ------------------------------------------------------------------------------------------------------

const bin = () => process.env.CARRIOT_BIN ?? "carriot";

function lookup(key: string | undefined): Monitor | null {
  const raw = key ? db.getMonitor(key) : null;
  try {
    return raw ? (JSON.parse(raw) as Monitor) : null;
  } catch {
    return null;
  }
}

function popup() {
  const b = bin();
  return listPopup({
    prompt: "monitors",
    header: "enter jump to its session (or start one) · ctrl-o Datadog · ctrl-r refresh · ctrl-t auto-refresh · esc close",
    initial: listing(autoOn() && Date.now() - fetchedAt() >= freshMs()),
    preview: `${b} monitors preview`,
    enter: `${b} monitors go`,
    open: `${b} monitors open`,
    reload: `${b} monitors list --fzf`,
    reloadForce: `${b} monitors list --fzf --force`,
    // Turning it on fetches at once when the list is stale; turning it off just shows the list as it is.
    binds: [`ctrl-t:execute-silent(${b} monitors auto toggle)+reload-sync(${b} monitors list --fzf)`],
  });
}

export async function monitors(args: string[]) {
  const [sub, ...rest] = args;
  switch (sub) {
    case undefined:
      return popup();
    case "list": {
      if (!rest.includes("--cached")) await ensureFresh(rest.includes("--force"));
      if (rest.includes("--json")) return console.log(JSON.stringify(sortMonitors(cachedMonitors()), null, 2));
      if (rest.includes("--fzf")) return console.log(listing(false));
      const error = db.getSetting("monitors_error");
      if (error) console.error(`${A.red}last refresh failed: ${error}${A.reset}`);
      const refs = liveRefs();
      return console.log(sortMonitors(cachedMonitors()).map((m) => row(m, sessionFor(m.id, refs))).join("\n"));
    }
    case "auto": {
      if (rest[0] === "on" || rest[0] === "off") setAuto(rest[0] === "on");
      else if (rest[0] === "toggle") setAuto(!autoOn());
      return console.log(`automatic refresh is ${autoOn() ? "on" : "off"} (ctrl-r or \`carriot monitors refresh\` always fetch)`);
    }
    case "refresh": {
      const r = await refresh();
      if (!r.ok) {
        console.error(r.error);
        process.exit(1);
      }
      return console.log(`${r.count} triggering monitors`);
    }
    case "preview": {
      const m = lookup(rest[0]);
      if (!m) return console.log("Nothing to show.");
      return console.log(preview(m, loadConfig(), sessionFor(m.id, liveRefs())));
    }
    case "open": {
      const m = lookup(rest[0]);
      if (m) Bun.spawnSync(["open", monitorUrl(loadConfig(), m.id)]);
      return;
    }
    case "go": {
      const m = lookup(rest[0]);
      if (!m) return;
      const session = sessionFor(m.id, liveRefs());
      const live = session ? core.resolve(session.id) : null;
      if (live) {
        const r = core.reconnect(live);
        if (r.error || !r.pane) return say(r.error ?? "could not reach that session");
        return tmux.jump(r.pane, !process.env.TMUX);
      }
      const r = core.newAgent({
        prompt: alertPrompt({ id: String(m.id), url: monitorUrl(loadConfig(), m.id) }),
        cwd: hubRoot(),
        name: `alert-${m.id}`,
        skipPermissions: true,
        pin: tmux.HOME_SESSION,
        category: "alert",
      });
      if (!r.ok || !r.pane) return say(r.message);
      return tmux.jump(r.pane, !process.env.TMUX);
    }
    default:
      console.error("usage: carriot monitors [list [--fzf|--json|--cached|--force] | auto [on|off|toggle] | refresh | preview <id> | go <id> | open <id>]");
      process.exit(1);
  }
}
