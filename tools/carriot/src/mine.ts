import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import * as core from "./core";
import * as db from "./db";
import { ansiFg, COLOUR } from "./palette";
import * as tmux from "./tmux";
import { isGateCheck, repoFromRemote } from "./work";

/**
 * Your open pull requests on GitHub and what keeps each from merging: failing checks, unresolved review threads,
 * requested changes, a missing Specter approval, conflicts. `carriot mine` shows them in a popup; Enter jumps to the
 * carriot session working on a PR, ctrl-o opens it on GitHub.
 */

// --- model --------------------------------------------------------------------------------------------------------

export interface Thread {
  path: string | null;
  line: number | null;
  author: string;
  body: string;
  outdated: boolean;
}

export interface Check {
  name: string;
  outcome: "pass" | "fail" | "pending";
  required: boolean;
}

export interface Gate {
  outcome: Check["outcome"];
  title: string | null;
  summary: string | null;
}

export interface Mine {
  repo: string;
  number: number;
  url: string;
  title: string;
  branch: string;
  base: string;
  updatedAt: string;
  draft: boolean;
  /** GitHub's mergeable: MERGEABLE, CONFLICTING or UNKNOWN. */
  mergeable: string;
  /** GitHub's mergeStateStatus: CLEAN, BLOCKED, DIRTY, BEHIND, UNSTABLE, HAS_HOOKS or UNKNOWN. */
  mergeState: string;
  /** APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED or null. */
  decision: string | null;
  queued: boolean;
  autoMerge: boolean;
  /** Each reviewer's latest review. */
  reviews: { login: string; state: string }[];
  /** Unresolved review threads. */
  threads: Thread[];
  /** One entry per check name; the merge gate is kept apart in `gate`. */
  checks: Check[];
  gate: Gate | null;
}

export const keyOf = (m: Pick<Mine, "repo" | "number">) => `${m.repo}#${m.number}`;
/** "infra#12381": the repo's short name and the PR number. */
export const refOf = (m: Pick<Mine, "repo" | "number">) => `${basename(m.repo)}#${m.number}`;

/** Logins that count as Specter, the automated reviewer; matched by prefix, case-insensitively. */
const BOTS = (process.env.CARRIOT_PR_REVIEW_BOTS ?? "specter")
  .split(",")
  .map((b) => b.trim().toLowerCase())
  .filter(Boolean);

const isBot = (login: string) => BOTS.some((b) => login.toLowerCase().startsWith(b));

// --- GitHub -------------------------------------------------------------------------------------------------------

const FAIL = new Set(["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "CANCELLED", "ERROR", "STALE"]);
const PASS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

function outcomeOf(c: any): Check["outcome"] {
  const raw = c.__typename === "StatusContext" ? c.state : c.status === "COMPLETED" ? c.conclusion : "PENDING";
  return PASS.has(raw) ? "pass" : FAIL.has(raw) ? "fail" : "pending";
}

/**
 * Checks by name. A name that ran several times (a superseded, cancelled run next to its rerun) counts as passing when
 * any run passed, else as pending when one is still going, else as failed.
 */
export function summarizeContexts(nodes: any[]): { checks: Check[]; gate: Gate | null } {
  const byName = new Map<string, Check>();
  let gate: Gate | null = null;
  for (const c of nodes) {
    const name = String(c.name ?? c.context ?? "");
    if (!name) continue;
    const outcome = outcomeOf(c);
    if (isGateCheck(name)) {
      if (!gate || outcome === "fail" || gate.outcome === "pass")
        gate = { outcome, title: c.title ?? null, summary: c.summary ?? null };
      continue;
    }
    const prev = byName.get(name);
    const required = !!c.isRequired || !!prev?.required;
    const rank = { pass: 0, pending: 1, fail: 2 };
    byName.set(name, { name, required, outcome: prev && rank[prev.outcome] < rank[outcome] ? prev.outcome : outcome });
  }
  return { checks: [...byName.values()], gate };
}

export function summarize(node: any): Mine {
  const contexts = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [];
  return {
    repo: node.repository.nameWithOwner,
    number: node.number,
    url: node.url,
    title: node.title,
    branch: node.headRefName,
    base: node.baseRefName,
    updatedAt: node.updatedAt,
    draft: !!node.isDraft,
    mergeable: node.mergeable ?? "UNKNOWN",
    mergeState: node.mergeStateStatus ?? "UNKNOWN",
    decision: node.reviewDecision || null,
    queued: !!node.isInMergeQueue,
    autoMerge: !!node.autoMergeRequest,
    reviews: (node.latestReviews?.nodes ?? []).map((r: any) => ({ login: r.author?.login ?? "ghost", state: r.state })),
    threads: (node.reviewThreads?.nodes ?? [])
      .filter((t: any) => !t.isResolved)
      .map((t: any) => ({
        path: t.path ?? null,
        line: t.line ?? null,
        author: t.comments?.nodes?.[0]?.author?.login ?? "ghost",
        body: t.comments?.nodes?.[0]?.body ?? "",
        outdated: !!t.isOutdated,
      })),
    ...summarizeContexts(contexts),
  };
}

/** The detail fields of one PR; `isRequired` has to be asked per pull request, hence the id. */
const detailFields = (id: string) => `number url title isDraft headRefName baseRefName updatedAt mergeable mergeStateStatus reviewDecision isInMergeQueue
  autoMergeRequest { enabledAt }
  repository { nameWithOwner }
  latestReviews(first: 20) { nodes { author { login } state } }
  reviewThreads(first: 50) { nodes { isResolved isOutdated path line comments(first: 1) { nodes { author { login } body } } } }
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
    __typename
    ... on CheckRun { name status conclusion title summary isRequired(pullRequestId: ${JSON.stringify(id)}) }
    ... on StatusContext { context state isRequired(pullRequestId: ${JSON.stringify(id)}) }
  } } } } } }`;

export const detailQuery = (ids: string[]) =>
  `query {\n${ids.map((id, i) => `  p${i}: node(id: ${JSON.stringify(id)}) { ... on PullRequest { ${detailFields(id)} } }`).join("\n")}\n}`;

/** Your open PRs, most recently updated first. Faster than a search, and it needs no login lookup. */
const OPEN = `query { viewer { pullRequests(states: OPEN, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { id repository { nameWithOwner isArchived } } } } }`;

function gh(args: string[]): string | null {
  try {
    const p = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "ignore" });
    return p.exitCode === 0 ? p.stdout.toString() : null;
  } catch {
    return null;
  }
}

const hubRoot = () => process.env.CARRIOT_NEW_CWD ?? join(import.meta.dir, "../../..");

/**
 * Whose PRs to show: CARRIOT_PR_OWNERS (comma-separated, `all` for everyone), else the owners of the repos cloned in
 * `.base/`, so forks and old contributions elsewhere stay out. Null means no filter.
 */
export function owners(): Set<string> | null {
  const env = process.env.CARRIOT_PR_OWNERS?.trim();
  if (env) return env === "all" ? null : new Set(env.split(",").map((o) => o.trim().toLowerCase()).filter(Boolean));
  const base = join(hubRoot(), ".base");
  let dirs: string[];
  try {
    dirs = readdirSync(base);
  } catch {
    return null;
  }
  const found = new Set<string>();
  for (const d of dirs) {
    const p = Bun.spawnSync(["git", "-C", join(base, d), "remote", "get-url", "origin"], { stdout: "pipe", stderr: "ignore" });
    const owner = p.exitCode === 0 ? repoFromRemote(p.stdout.toString())?.split("/")[0] : null;
    if (owner) found.add(owner.toLowerCase());
  }
  return found.size ? found : null;
}

export type Fetched = { ok: true; prs: Mine[] } | { ok: false; error: string };

/** Your open PRs, with their checks, reviews and threads: two `gh` calls however many PRs there are. */
export function fetchMine(): Fetched {
  const found = gh(["api", "graphql", "-f", `query=${OPEN}`]);
  if (!found) return { ok: false, error: "GitHub did not answer (is gh logged in?)" };
  const scope = owners();
  let ids: string[];
  try {
    ids = JSON.parse(found).data.viewer.pullRequests.nodes
      .filter((n: any) => n?.id && !n.repository.isArchived && (!scope || scope.has(String(n.repository.nameWithOwner).split("/")[0].toLowerCase())))
      .map((n: any) => n.id);
  } catch {
    return { ok: false, error: "unexpected answer from GitHub" };
  }
  const prs: Mine[] = [];
  for (let i = 0; i < ids.length; i += 20) {
    const out = gh(["api", "graphql", "-f", `query=${detailQuery(ids.slice(i, i + 20))}`]);
    if (!out) return { ok: false, error: "GitHub did not return the PR details" };
    try {
      for (const node of Object.values(JSON.parse(out).data ?? {})) if (node) prs.push(summarize(node));
    } catch {
      return { ok: false, error: "unexpected answer from GitHub" };
    }
  }
  return { ok: true, prs };
}

// --- what blocks a PR ---------------------------------------------------------------------------------------------

export type Level = "red" | "amber" | "info";

export interface Blocker {
  /** Short label for the list row. */
  tag: string;
  level: Level;
  text: string;
  detail: string[];
}

const snippet = (body: string, n = 90) => {
  const line = body.replace(/\s+/g, " ").trim();
  return line.length > n ? `${line.slice(0, n - 1)}…` : line;
};

const names = (checks: Check[]) => checks.map((c) => c.name);

/**
 * What stands between this PR and a merge, most serious first. A check is "required" when GitHub requires it; where
 * the only required check is the merge gate, which carriot never counts as CI, every other check counts instead.
 */
export function blockers(m: Mine): Blocker[] {
  const out: Blocker[] = [];
  const add = (tag: string, level: Level, text: string, detail: string[] = []) => out.push({ tag, level, text, detail });

  if (m.draft) add("draft", "info", "Draft: not ready for review, so Specter has not looked at it");
  if (m.mergeable === "CONFLICTING" || m.mergeState === "DIRTY") add("conflict", "red", `Merge conflicts with ${m.base}`);

  const strict = m.checks.some((c) => c.required);
  const counts = (c: Check) => c.required || !strict;
  const failed = m.checks.filter((c) => c.outcome === "fail");
  const hard = failed.filter(counts);
  if (hard.length) add(`ci✗${hard.length}`, "red", `${hard.length} ${strict ? "required " : ""}check${hard.length === 1 ? "" : "s"} failing`, names(hard));
  const soft = failed.filter((c) => !counts(c));
  if (soft.length) add(`opt✗${soft.length}`, "amber", `${soft.length} optional check${soft.length === 1 ? "" : "s"} failing`, names(soft));

  const changers = m.reviews.filter((r) => r.state === "CHANGES_REQUESTED").map((r) => r.login);
  if (changers.length || m.decision === "CHANGES_REQUESTED") add("changes", "red", "Changes requested", changers.map((l) => `@${l}`));

  if (m.threads.length) {
    const live = m.threads.filter((t) => !t.outdated).length;
    add(
      `threads ${m.threads.length}`,
      "amber",
      `${m.threads.length} unresolved review thread${m.threads.length === 1 ? "" : "s"}${live < m.threads.length ? ` (${m.threads.length - live} outdated)` : ""}`,
      m.threads.map((t) => `${t.path ?? "(general)"}${t.line ? `:${t.line}` : ""} @${t.author}: ${snippet(t.body)}`),
    );
  }

  const specter = m.reviews.filter((r) => isBot(r.login));
  const approved = specter.some((r) => r.state === "APPROVED");
  const asksChanges = specter.some((r) => r.state === "CHANGES_REQUESTED");
  if (!m.draft && !approved && !asksChanges) {
    const said = specter.length ? `${specter.map((r) => `@${r.login}`).join(", ")} only commented` : "no review from Specter yet";
    const why = m.gate?.outcome === "fail" && m.gate.title && /specter/i.test(m.gate.title) ? [m.gate.title] : [];
    add("specter✗", "amber", "Specter has not approved", [said, ...why]);
  }
  if (!m.draft && m.decision === "REVIEW_REQUIRED" && approved) add("review", "amber", "Needs an approving review from a person");

  if (m.mergeState === "BEHIND") add("behind", "amber", `Branch is behind ${m.base}`);

  const pending = m.checks.filter((c) => c.outcome === "pending" && counts(c));
  if (pending.length) add(`ci…${pending.length}`, "info", `${pending.length} check${pending.length === 1 ? "" : "s"} still running`, names(pending));

  const serious = out.some((b) => b.level !== "info");
  if (m.gate?.outcome === "fail" && !serious && !m.draft)
    add("gate", "amber", `Merge gate: ${m.gate.title ?? "failing"}`, (m.gate.summary ?? "").split("\n").map((l) => l.replace(/^[#\s-]+/, "").trim()).filter(Boolean));
  else if (m.mergeState === "BLOCKED" && !serious && !pending.length && !m.draft && !m.queued)
    add("blocked", "amber", "Blocked by branch rules GitHub does not detail; open the PR to see which");

  if (m.queued) add("queued", "info", "In the merge queue");
  else if (m.autoMerge) add("auto-merge", "info", "Auto-merge is on");
  return out;
}

export type Status = "blocked" | "attention" | "running" | "unknown" | "ready" | "queued" | "draft";
const ORDER: Status[] = ["blocked", "attention", "running", "unknown", "ready", "queued", "draft"];

export function statusOf(m: Mine, list = blockers(m)): Status {
  if (m.queued) return "queued";
  if (m.draft) return "draft";
  if (list.some((b) => b.level === "red")) return "blocked";
  if (list.some((b) => b.level === "amber")) return "attention";
  if (list.some((b) => b.tag.startsWith("ci…"))) return "running";
  return ["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(m.mergeState) ? "ready" : "unknown";
}

/** Worst first, then the most recently updated. */
export function sortMine(prs: Mine[]): Mine[] {
  return [...prs].sort((a, b) => ORDER.indexOf(statusOf(a)) - ORDER.indexOf(statusOf(b)) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

// --- sessions -----------------------------------------------------------------------------------------------------

export interface SessionRef {
  id: string;
  name: string;
  state: string;
  repo: string | null;
  branch: string | null;
  pr: number | null;
}

/** The session working on a PR: the one that has its number, else the one on its branch. `refs` come most urgent first. */
export function sessionFor(m: Mine, refs: SessionRef[]): SessionRef | undefined {
  const same = (r: SessionRef) => r.repo?.toLowerCase() === m.repo.toLowerCase();
  return refs.find((r) => same(r) && r.pr === m.number) ?? refs.find((r) => same(r) && r.branch === m.branch);
}

/** Sessions as the database has them: no reconcile against tmux, so it stays fast enough to run on every preview. */
export function liveRefs(): SessionRef[] {
  return core.sorted().map((s) => {
    const w = db.getWork(s.id);
    const pr = w?.pr ? JSON.parse(w.pr) : null;
    return { id: s.id, name: core.displayName(s), state: s.state, repo: w?.repo ?? pr?.repo ?? null, branch: w?.branch ?? null, pr: pr?.number ?? null };
  });
}

// --- cache --------------------------------------------------------------------------------------------------------

/** How old the list may be before opening the popup fetches again; the watcher keeps it warmer than this. */
const FRESH_MS = Number(process.env.CARRIOT_PR_MINE_FRESH_SECONDS ?? 45) * 1000;

export function cachedPrs(): Mine[] {
  return db.getMinePrs().flatMap((text) => {
    try {
      return [JSON.parse(text) as Mine];
    } catch {
      return [];
    }
  });
}

const fetchedAt = () => Number(db.getSetting("mine_fetched") ?? 0);
const isRefreshing = () => Date.now() - Number(db.getSetting("mine_refreshing") ?? 0) < 60_000;

/** A fresh look at GitHub, kept in the database for everything else to read. A failure leaves the last list in place. */
export function refresh(): Fetched {
  db.putSetting("mine_refreshing", String(Date.now()));
  try {
    const r = fetchMine();
    if (r.ok) {
      db.putMinePrs(r.prs.map((m) => ({ key: keyOf(m), data: JSON.stringify(m) })));
      db.putSetting("mine_fetched", String(Date.now()));
      db.putSetting("mine_error", "");
    } else db.putSetting("mine_error", r.error);
    return r;
  } finally {
    db.putSetting("mine_refreshing", "0");
  }
}

/**
 * Fetches unless the list is fresh. When another process (the watcher) is already fetching, waits for it rather than
 * asking GitHub twice.
 */
export function ensureFresh(force = false) {
  const young = () => Date.now() - fetchedAt() < (force ? 5_000 : FRESH_MS);
  if (!force && young()) return;
  for (let waited = 0; isRefreshing() && waited < 30_000; waited += 200) Bun.sleepSync(200);
  if (!young()) refresh();
}

// --- rendering ----------------------------------------------------------------------------------------------------

const A = {
  red: ansiFg(COLOUR.blocked),
  amber: ansiFg(COLOUR.waiting),
  green: ansiFg(COLOUR.working),
  blue: ansiFg(COLOUR.planning),
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  reset: "\x1b[0m",
};

const LEVEL_COLOUR: Record<Level, string> = { red: A.red, amber: A.amber, info: A.dim };
const STATUS_COLOUR: Record<Status, string> = { blocked: A.red, attention: A.amber, running: A.blue, unknown: A.dim, ready: A.green, queued: A.green, draft: A.dim };
const STATUS_WORD: Record<Status, string> = {
  blocked: "blocked",
  attention: "needs attention",
  running: "checks running",
  unknown: "state unknown",
  ready: "ready to merge",
  queued: "in the merge queue",
  draft: "draft",
};

const ANSI = /\x1b\[[0-9;]*m|\x1b\]8;;[^\x07]*\x07/g;
const width = (s: string) => Bun.stringWidth(s.replace(ANSI, ""));
const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - width(s)));

const tagged = (list: Blocker[]) =>
  list.map((b) => `${LEVEL_COLOUR[b.level]}${b.tag}${A.reset}`).join(" ");

/** One list row: status dot, reference, the blockers as short tags, the session on it, then the title. */
export function row(m: Mine, session?: SessionRef): string {
  const list = blockers(m);
  const status = statusOf(m, list);
  const tags = status === "ready" ? `${A.green}ready${A.reset}` : tagged(list.filter((b) => b.tag !== "draft" || list.length === 1));
  const where = session ? `${A.blue}→ ${session.name}${A.reset}` : `${A.dim}no session${A.reset}`;
  return `${STATUS_COLOUR[status]}●${A.reset} ${A.bold}${pad(refOf(m), 24)}${A.reset} ${pad(tags, 34)} ${pad(where, 26)} ${m.title}`;
}

/** Everything about one PR, for the preview pane. */
export function preview(m: Mine, session?: SessionRef): string {
  const list = blockers(m);
  const status = statusOf(m, list);
  const lines: string[] = [];
  lines.push(`${A.bold}${refOf(m)}${A.reset}  ${m.title}`);
  lines.push(`${A.dim}${m.url}${A.reset}`);
  lines.push(`${A.dim}${m.branch} → ${m.base} · updated ${core.ago(Date.parse(m.updatedAt))} ago${A.reset}`);
  lines.push(session ? `${A.blue}session ${session.name}${A.reset} ${A.dim}(${session.state}), enter jumps to it${A.reset}` : `${A.dim}no carriot session on this PR, enter opens it on GitHub${A.reset}`);
  lines.push("", `${STATUS_COLOUR[status]}${A.bold}${STATUS_WORD[status].toUpperCase()}${A.reset}`);
  const shown = list.filter((b) => b.level !== "info" || b.detail.length || b.tag !== "draft");
  if (!shown.length && status === "ready") lines.push(`${A.green}nothing blocks it${A.reset}`);
  for (const b of shown) {
    lines.push(`${LEVEL_COLOUR[b.level]}${b.level === "info" ? "·" : "✗"} ${b.text}${A.reset}`);
    for (const d of b.detail.slice(0, 12)) lines.push(`    ${A.dim}${d}${A.reset}`);
    if (b.detail.length > 12) lines.push(`    ${A.dim}… ${b.detail.length - 12} more${A.reset}`);
  }
  const by = (o: Check["outcome"]) => m.checks.filter((c) => c.outcome === o).length;
  lines.push("", `${A.bold}Checks${A.reset} ${A.dim}${by("pass")} passed · ${by("fail")} failing · ${by("pending")} running${m.checks.some((c) => c.required) ? ` · ${m.checks.filter((c) => c.required).length} required` : ""}${A.reset}`);
  if (m.reviews.length) lines.push(`${A.bold}Reviews${A.reset} ${A.dim}${m.reviews.map((r) => `@${r.login} ${r.state.toLowerCase().replace(/_/g, " ")}`).join(" · ")}${A.reset}`);
  if (m.gate?.outcome === "fail" && m.gate.summary) {
    lines.push("", `${A.bold}Merge gate${A.reset} ${A.dim}${m.gate.title ?? ""}${A.reset}`);
    for (const l of m.gate.summary.split("\n").map((x) => x.trim()).filter(Boolean)) lines.push(`  ${A.dim}${l.replace(/^#+\s*/, "")}${A.reset}`);
  }
  return lines.join("\n");
}

const fzfRow = (m: Mine, refs: SessionRef[]) => `${keyOf(m)}\t${row(m, sessionFor(m, refs))}`;

// --- command ------------------------------------------------------------------------------------------------------

const bin = () => process.env.CARRIOT_BIN ?? "carriot";

function lookup(key: string | undefined): Mine | null {
  const text = key ? db.getMinePr(key) : null;
  try {
    return text ? (JSON.parse(text) as Mine) : null;
  } catch {
    return null;
  }
}

function say(message: string) {
  if (!tmux.flash(`carriot: ${message}`, 3500)) console.log(message);
}

/** First line of the list (fzf shows it as a header): how old the list is, or why the last refresh failed. */
function statusLine(refreshing: boolean): string {
  const at = fetchedAt();
  const error = db.getSetting("mine_error");
  const age = at ? `updated ${core.ago(at)} ago` : "not fetched yet";
  return `\t${A.dim}${age}${refreshing ? " · refreshing…" : ""}${A.reset}${error ? ` ${A.red}· last refresh failed: ${error}${A.reset}` : ""}`;
}

/** The popup's list: a status line, then the PRs, worst first. Reads the database only. */
function listing(refreshing: boolean): string {
  const refs = liveRefs();
  return [statusLine(refreshing), ...sortMine(cachedPrs()).map((m) => fzfRow(m, refs))].join("\n");
}

/**
 * fzf with the stored list on screen at once. `reload-sync` fetches when the list is stale and swaps the result in
 * only when it is done, so the old rows stay visible (a plain `reload` would blank them while GitHub answers).
 */
function popup() {
  if (!Bun.which("fzf")) {
    console.error("fzf not found");
    process.exit(1);
  }
  const b = bin();
  const stale = Date.now() - fetchedAt() >= FRESH_MS;
  const p = Bun.spawn(
    [
      "fzf",
      "--ansi",
      "--no-sort",
      "--layout=reverse",
      "--delimiter=\t",
      "--with-nth=2",
      "--header-lines=1",
      "--prompt=pull requests › ",
      "--header=enter jump to its session (GitHub if none) · ctrl-o GitHub · ctrl-r refresh · esc close",
      `--preview=${b} mine preview {1}`,
      "--preview-window=down,55%,wrap",
      `--bind=enter:become(${b} mine go {1})`,
      `--bind=ctrl-o:execute-silent(${b} mine open {1})`,
      `--bind=ctrl-r:reload-sync(${b} mine list --fzf --force)`,
      `--bind=start:reload-sync(${b} mine list --fzf)`,
    ],
    { stdin: "pipe", stdout: "inherit", stderr: "inherit" },
  );
  p.stdin.write(`${listing(stale)}\n`);
  p.stdin.end();
  return p.exited.then((code) => process.exit(code === 130 ? 0 : code));
}

export async function mine(args: string[]) {
  const [sub, ...rest] = args;
  switch (sub) {
    case undefined:
      return popup();
    case "list": {
      const fzf = rest.includes("--fzf");
      if (!rest.includes("--cached")) ensureFresh(rest.includes("--force"));
      if (rest.includes("--json")) return console.log(JSON.stringify(sortMine(cachedPrs()).map((m) => ({ ...m, status: statusOf(m), blockers: blockers(m) })), null, 2));
      if (fzf) return console.log(listing(false));
      const error = db.getSetting("mine_error");
      if (error) console.error(`${A.red}last refresh failed: ${error}${A.reset}`);
      const refs = liveRefs();
      return console.log(sortMine(cachedPrs()).map((m) => row(m, sessionFor(m, refs))).join("\n"));
    }
    case "refresh": {
      const r = refresh();
      if (!r.ok) {
        console.error(r.error);
        process.exit(1);
      }
      return console.log(`${r.prs.length} open PRs`);
    }
    case "preview": {
      const m = lookup(rest[0]);
      return console.log(m ? preview(m, sessionFor(m, liveRefs())) : "Nothing to show.");
    }
    case "open": {
      const m = lookup(rest[0]);
      if (m) Bun.spawnSync(["open", m.url]);
      return;
    }
    case "go": {
      const m = lookup(rest[0]);
      if (!m) return;
      const session = sessionFor(m, liveRefs());
      const live = session ? core.resolve(session.id) : null;
      if (live) {
        const r = core.reconnect(live);
        if (r.error || !r.pane) return say(r.error ?? "could not reach that session");
        return tmux.jump(r.pane, !process.env.TMUX);
      }
      Bun.spawnSync(["open", m.url]);
      return say(`no session on ${refOf(m)}, opened it on GitHub`);
    }
    default:
      console.error("usage: carriot mine [list [--fzf|--json|--cached|--force] | refresh | preview <key> | go <key> | open <key>]");
      process.exit(1);
  }
}
