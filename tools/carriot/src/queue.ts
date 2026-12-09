import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as db from "./db";
import { gh, owners } from "./mine";

/**
 * The review queue, found by carriot itself: your saved GitHub search, split the way GitHub's search wants it, and the
 * PRs that do not need you filtered out. The rules are the review-queue skill's (Steps 2 and 3), kept in code so the
 * board can find new PRs without a conversation: automation authors, PRs already reviewed on their current head, and
 * PRs with open bot findings.
 */

// --- config -------------------------------------------------------------------------------------------------------

/** Local, untracked file (it names teams and bots): `{ "url": "<GitHub pulls search link>" }`, see the README. */
export const CONFIG_PATH = process.env.CARRIOT_REVIEWS_CONFIG ?? join(homedir(), ".config/carriot/reviews.json");

export interface QueueConfig {
  /** The search, `@me` still in it. */
  query: string;
  /** Logins (or parts of them) of automation whose PRs are not reviewed. */
  ignoreAuthors: string[];
  /** Review bots whose open threads at these severities hold a PR back: `{ "specter": ["Critical", "High", "Medium"] }`. */
  findingBots: Record<string, string[]>;
  /** Teams (`org/slug`) the search asks for a review from. */
  teams: string[];
}

const DEFAULT_IGNORE = ["renovate", "dependabot"];
const DEFAULT_BOTS: Record<string, string[]> = { specter: ["Critical", "High", "Medium"], coderabbit: ["Critical", "Major"] };

/** Positive `team-review-requested:org/team` terms of a search: the teams whose approval puts a PR in the queue. */
export const teamsOf = (query: string) => [...query.matchAll(/(?<![-\w])team-review-requested:([\w.-]+\/[\w.-]+)/g)].map((m) => m[1]);

export function parseConfig(source: string): QueueConfig {
  let raw: any;
  try {
    raw = JSON.parse(source);
  } catch {
    throw new Error("not valid JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("expected an object");
  let query = typeof raw.query === "string" ? raw.query.trim() : "";
  if (!query && typeof raw.url === "string") {
    try {
      query = new URL(raw.url).searchParams.get("q")?.trim() ?? "";
    } catch {
      throw new Error("url is not a link");
    }
  }
  if (!query) throw new Error("needs a url (your GitHub pulls search link) or a query");
  const list = (v: unknown, fallback: string[]) => (Array.isArray(v) ? v.map((x) => String(x).toLowerCase()) : fallback);
  const bots: Record<string, string[]> = {};
  for (const [bot, levels] of Object.entries(raw.findingBots ?? DEFAULT_BOTS)) bots[bot.toLowerCase()] = Array.isArray(levels) ? levels.map(String) : [];
  return { query, ignoreAuthors: list(raw.ignoreAuthors, DEFAULT_IGNORE), findingBots: bots, teams: teamsOf(query) };
}

export function loadConfig(path = CONFIG_PATH): QueueConfig {
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch {
    throw new Error(`no review queue configured: create ${path} with {"url": "<your GitHub pulls search link>"}`);
  }
  try {
    return parseConfig(source);
  } catch (err) {
    throw new Error(`${path}: ${(err as Error).message}`);
  }
}

export const configured = () => {
  try {
    readFileSync(CONFIG_PATH);
    return true;
  } catch {
    return false;
  }
};

// --- the search ---------------------------------------------------------------------------------------------------

/**
 * GitHub's search mishandles `(A OR B)` next to other qualifiers (a value glued to `)` swallows it), so each group is
 * split into one query per alternative, which are run apart and merged. `@me` is replaced by your login, which the API
 * does not do.
 */
export function expandQuery(query: string, login: string): string[] {
  const text = query.replace(/@me\b/g, login).replace(/\s+/g, " ").trim();
  const group = text.match(/\(([^()]*\sOR\s[^()]*)\)/);
  if (!group) return [text];
  return group[1]
    .split(/\s+OR\s+/)
    .map((alt) => alt.trim())
    .filter(Boolean)
    .flatMap((alt) => expandQuery(text.replace(group[0], alt), login));
}

// --- filters ------------------------------------------------------------------------------------------------------

export interface Candidate {
  key: string;
  repo: string;
  number: number;
  url: string;
  title: string;
  author: string;
  authorIsBot: boolean;
  headOid: string;
  updatedAt: string;
  /** Teams the PR still asks for a review (`org/slug`). */
  requestedTeams: string[];
  /** Each reviewer's latest decisive or commenting review. */
  reviews: { login: string; isBot: boolean; state: string; commit: string | null; at: number }[];
  /** First comment of each unresolved review thread. */
  openThreads: { login: string; body: string }[];
}

export type Verdict = { needs: true } | { needs: false; reason: string };

const matches = (login: string, parts: string[]) => parts.some((p) => login.toLowerCase().includes(p.replace(/\[bot\]$/, "")));

/** Open threads from a review bot at a severity that holds the PR back. */
export function botFindings(c: Candidate, bots: Record<string, string[]>): number {
  return c.openThreads.filter((t) => {
    const entry = Object.entries(bots).find(([bot]) => t.login.toLowerCase().includes(bot));
    if (!entry) return false;
    const head = t.body.slice(0, 240);
    return entry[1].some((level) => new RegExp(`(?<![A-Za-z])${level}(?![a-z])`).test(head));
  }).length;
}

/**
 * Whether a PR needs your review. `teamMembers` says who is on each team the PR still asks (needed only to judge another
 * person's verdict: a team's request is met by a member of it, not by anyone).
 */
export function judge(c: Candidate, cfg: QueueConfig, me: string, teamMembers: (team: string) => string[] = () => []): Verdict {
  const lower = (s: string) => s.toLowerCase();
  if (matches(c.author, cfg.ignoreAuthors)) return { needs: false, reason: "automation" };

  const humans = c.reviews.filter((r) => !r.isBot && lower(r.login) !== lower(c.author) && !Object.keys(cfg.findingBots).some((b) => lower(r.login).includes(b)));
  const decisive = humans.filter((r) => (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED") && r.commit === c.headOid);
  const mine = decisive.find((r) => lower(r.login) === lower(me));
  if (mine) return { needs: false, reason: `you ${mine.state === "APPROVED" ? "approved" : "requested changes"} on this commit` };
  const asked = c.requestedTeams.filter((t) => cfg.teams.includes(t));
  for (const r of decisive) {
    // With a team still asked for, only a member's verdict counts.
    const ok = !asked.length || asked.some((t) => teamMembers(t).map(lower).includes(lower(r.login)));
    if (ok) return { needs: false, reason: `@${r.login} already ${r.state === "APPROVED" ? "approved" : "requested changes"}` };
  }

  const myComment = humans.find((r) => lower(r.login) === lower(me) && r.state === "COMMENTED");
  if (myComment && myComment.commit === c.headOid) return { needs: false, reason: "waiting on the author" };

  const findings = botFindings(c, cfg.findingBots);
  if (findings) return { needs: false, reason: `${findings} open bot finding${findings === 1 ? "" : "s"}` };
  return { needs: true };
}

// --- GitHub -------------------------------------------------------------------------------------------------------

const NODE = `id number url title isDraft state headRefOid updatedAt
  repository { nameWithOwner isArchived }
  author { login __typename }
  reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on Team { slug organization { login } } } } }
  reviews(last: 100) { nodes { author { login __typename } state submittedAt commit { oid } } }
  reviewThreads(first: 100) { pageInfo { hasNextPage endCursor } nodes { isResolved comments(first: 1) { nodes { author { login } body } } } }`;

const SEARCH = `query($q: String!) { search(query: $q, type: ISSUE, first: 100) { nodes { ... on PullRequest { ${NODE} } } } }`;

const MORE_THREADS = `query($id: ID!, $after: String) { node(id: $id) { ... on PullRequest { reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { isResolved comments(first: 1) { nodes { author { login } body } } } } } } }`;

export function toCandidate(n: any): Candidate {
  // A reviewer's latest review that is a decision, else their latest comment.
  const byPerson = new Map<string, any>();
  for (const r of [...(n.reviews?.nodes ?? [])].sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt))) {
    const login = r.author?.login;
    if (!login || !["APPROVED", "CHANGES_REQUESTED", "COMMENTED"].includes(r.state)) continue;
    const prev = byPerson.get(login);
    if (!prev || r.state !== "COMMENTED" || prev.state === "COMMENTED") byPerson.set(login, r);
  }
  return {
    key: `${n.repository.nameWithOwner}#${n.number}`,
    repo: n.repository.nameWithOwner,
    number: n.number,
    url: n.url,
    title: n.title,
    author: n.author?.login ?? "ghost",
    authorIsBot: n.author?.__typename === "Bot",
    headOid: n.headRefOid,
    updatedAt: n.updatedAt,
    requestedTeams: (n.reviewRequests?.nodes ?? []).flatMap((x: any) => (x.requestedReviewer?.__typename === "Team" ? [`${x.requestedReviewer.organization.login}/${x.requestedReviewer.slug}`] : [])),
    reviews: [...byPerson.values()].map((r) => ({ login: r.author.login, isBot: r.author.__typename === "Bot", state: r.state, commit: r.commit?.oid ?? null, at: Date.parse(r.submittedAt) })),
    openThreads: (n.reviewThreads?.nodes ?? [])
      .filter((t: any) => !t.isResolved)
      .map((t: any) => ({ login: t.comments?.nodes?.[0]?.author?.login ?? "", body: t.comments?.nodes?.[0]?.body ?? "" })),
  };
}

/** Members of a team, remembered for six hours (`org/slug`). */
function members(team: string): string[] {
  const cached = db.getSetting(`team_${team}`);
  if (cached) {
    try {
      const { at, logins } = JSON.parse(cached);
      if (Date.now() - at < 6 * 3_600_000) return logins;
    } catch {}
  }
  const out = gh(["api", "--paginate", `orgs/${team.split("/")[0]}/teams/${team.split("/")[1]}/members`, "--jq", ".[].login"]);
  const logins = out ? out.split("\n").map((l) => l.trim()).filter(Boolean) : [];
  if (logins.length) db.putSetting(`team_${team}`, JSON.stringify({ at: Date.now(), logins }));
  return logins;
}

/** A PR that needs your review, as the board keeps it. */
export interface QueueItem {
  key: string;
  repo: string;
  number: number;
  url: string;
  title: string;
  author: string;
  headOid: string;
  updatedAt: string;
}

export const toItem = (c: Candidate): QueueItem => ({ key: c.key, repo: c.repo, number: c.number, url: c.url, title: c.title, author: c.author, headOid: c.headOid, updatedAt: c.updatedAt });

export function cachedQueue(): QueueItem[] {
  return db.getReviewQueue().flatMap((raw) => {
    try {
      return [JSON.parse(raw) as QueueItem];
    } catch {
      return [];
    }
  });
}

/** What a discovery found, kept for the board; what it skipped is kept too, to show why (`carriot reviews queue`). */
export function storeFound(found: Found) {
  db.putReviewQueue(found.needs.map((c) => ({ key: c.key, data: JSON.stringify(toItem(c)) })));
  db.putSetting("queue_skipped", JSON.stringify(found.skipped.map((s) => ({ ...toItem(s.candidate), reason: s.reason }))));
  db.putSetting("queue_fetched", String(Date.now()));
  db.putSetting("queue_error", "");
}

/** A fresh discovery, kept in the database; the error is kept too when it fails. */
export function refreshQueue(): Discovered {
  try {
    const r = discover(loadConfig());
    if (r.ok) storeFound(r.found);
    else db.putSetting("queue_error", r.error);
    return r;
  } catch (err) {
    db.putSetting("queue_error", (err as Error).message);
    return { ok: false, error: (err as Error).message };
  }
}

export interface Found {
  /** PRs that need your review. */
  needs: Candidate[];
  /** The rest, with why. */
  skipped: { candidate: Candidate; reason: string }[];
}

export type Discovered = { ok: true; found: Found } | { ok: false; error: string };

/** Runs the saved search and filters it: one `gh` call per alternative of the search, plus a few for long threads. */
export function discover(cfg = loadConfig()): Discovered {
  const login = db.getSetting("gh_login") || gh(["api", "user", "--jq", ".login"])?.trim();
  if (!login) return { ok: false, error: "could not ask GitHub who you are (is gh logged in?)" };
  db.putSetting("gh_login", login);
  const scope = owners();
  const merged = new Map<string, any>();
  for (const q of expandQuery(cfg.query, login)) {
    const out = gh(["api", "graphql", "-f", `query=${SEARCH}`, "-f", `q=${q}`]);
    if (!out) return { ok: false, error: "GitHub search failed" };
    try {
      for (const n of JSON.parse(out).data.search.nodes)
        if (n?.id && !n.repository.isArchived && n.state === "OPEN" && !merged.has(n.id) && (!scope || scope.has(n.repository.nameWithOwner.split("/")[0].toLowerCase()))) merged.set(n.id, n);
    } catch {
      return { ok: false, error: "unexpected answer from GitHub search" };
    }
  }
  // Long PRs: never judge a bot-finding count from the first page of threads.
  for (const n of merged.values()) {
    let page = n.reviewThreads?.pageInfo;
    for (let i = 0; page?.hasNextPage && i < 8; i++) {
      const out = gh(["api", "graphql", "-f", `query=${MORE_THREADS}`, "-f", `id=${n.id}`, "-f", `after=${page.endCursor}`]);
      if (!out) break;
      try {
        const more = JSON.parse(out).data.node.reviewThreads;
        n.reviewThreads.nodes.push(...more.nodes);
        page = more.pageInfo;
      } catch {
        break;
      }
    }
  }
  const found: Found = { needs: [], skipped: [] };
  const cache = new Map<string, string[]>();
  const teamMembers = (t: string) => cache.get(t) ?? (cache.set(t, members(t)), cache.get(t)!);
  for (const n of [...merged.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))) {
    const c = toCandidate(n);
    const v = judge(c, cfg, login, teamMembers);
    if (v.needs) found.needs.push(c);
    else found.skipped.push({ candidate: c, reason: v.reason });
  }
  return { ok: true, found };
}
