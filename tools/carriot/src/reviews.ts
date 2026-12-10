import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import * as core from "./core";
import * as db from "./db";
import { A, clip, pad, popup as listPopup, say } from "./listpopup";
import { blockers as mergeBlockers, detailFields, gh, liveRefs, owners, refOf as prRefOf, sessionFor, summarize, type Mine } from "./mine";
import { cachedQueue, configured as queueConfigured, refreshQueue, type QueueItem } from "./queue";
import { act, approveSilently, itemOf, nothingToApprove } from "./review-act";
import * as reviewer from "./reviewer";
import * as tmux from "./tmux";

/**
 * The PRs you reviewed lately and how each one stands: your verdict and whether the author moved on since, what the
 * review found, and what still blocks the PR. `carriot reviews` shows them in a popup (prefix B). GitHub is the
 * source for posted reviews; a review session you run yourself can add what GitHub cannot know yet (a verdict
 * proposed but not posted, a PR skipped and why) through `carriot reviews note`.
 */

// --- model --------------------------------------------------------------------------------------------------------

export interface MyReview {
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";
  at: number;
  /** The commit the review was written on. */
  commit: string | null;
  body: string;
  inline: number;
}

export interface Reviewed {
  /** The PR as its author sees it: checks, threads, conflicts, Specter. */
  pr: Mine;
  author: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  headOid: string;
  additions: number;
  deletions: number;
  files: number;
  /** Specter's score out of 10, from the PR description. */
  specter: number | null;
  /** The first line of prose of the PR description, for a summary when the review has none. */
  lead: string | null;
  me: MyReview | null;
}

export type Verdict = "approve" | "request-changes" | "comment" | "reapprove" | "skip";
export const VERDICTS: Verdict[] = ["approve", "request-changes", "comment", "reapprove", "skip"];
export type NoteState = "proposed" | "posted" | "skipped";
export const NOTE_STATES: NoteState[] = ["proposed", "posted", "skipped"];

/** What a review session recorded about a PR. */
export interface Note {
  state: NoteState;
  verdict?: Verdict;
  summary?: string;
  blockers?: string[];
  /** Why it was skipped, or what it waits on. */
  reason?: string;
  head?: string;
  /** Enough to list the PR before GitHub has been asked about it. */
  title?: string;
  author?: string;
  /** The drafted review: text for the PR and the inline comments, which carriot's own review run writes. */
  body?: string;
  inline?: { path: string; line: number; kind: "blocker" | "nitpick"; body: string }[];
  /** How many non-blocking comments the proposal carries (an approval with these is "approve with nitpicks"). */
  nits?: number;
  /** Written by an unattended review rather than recorded by a session you ran. */
  auto?: boolean;
  at: number;
}

export interface Entry {
  key: string;
  repo: string;
  number: number;
  url: string;
  title: string;
  author: string;
  row: Reviewed | null;
  note: Note | null;
  /** Set when the saved search lists the PR as needing your review. */
  item?: QueueItem | null;
  /** The unattended review of it, if there is one. */
  job?: reviewer.Job | null;
}

export const keyOf = (repo: string, number: number) => `${repo}#${number}`;

/** `owner/repo#12` or a PR link. */
export function parseKey(text: string): { repo: string; number: number } | null {
  const link = text.match(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/);
  if (link) return { repo: link[1], number: Number(link[2]) };
  const short = text.trim().match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
  return short ? { repo: short[1], number: Number(short[2]) } : null;
}

/** Specter's score from a PR description ("Score details (8/10)", "Preliminary score: 7/10"). */
export function parseScore(body: string | null | undefined): number | null {
  const m = (body ?? "").match(/(?:score details|preliminary score)[^0-9\n]{0,24}\(?\s*(\d{1,2})\s*\/\s*10/i);
  return m ? Number(m[1]) : null;
}

const plain = (t: string) => t.replace(/🤖️?/g, "").replace(/[*_`]/g, "").trim();
const BULLET = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/;

/** The blockers a review body lists: the bullets under a "Blockers" heading, or text after "Blockers:". */
export function reviewBlockers(body: string): string[] {
  const lines = body.replace(/\r/g, "").split("\n");
  const head = (l: string) => plain(l).replace(/^[#>\s]+/, "");
  const at = lines.findIndex((l) => /^blockers?\b/i.test(head(l)));
  if (at < 0) return [];
  const out: string[] = [];
  const inline = head(lines[at]).replace(/^blockers?\s*[:\-–]?\s*/i, "");
  if (inline) out.push(inline);
  for (let i = at + 1; i < lines.length && out.length < 8; i++) {
    const l = lines[i];
    const b = l.match(BULLET);
    if (b) out.push(plain(b[1]));
    else if (!l.trim()) {
      if (out.length) break;
    } else if (/^#{1,6}\s/.test(l) || /^\*\*[^*]+\*\*:?\s*$/.test(l.trim())) break;
    else if (out.length) out[out.length - 1] += ` ${plain(l)}`;
    else break;
  }
  return out.filter((x) => x && !/^none\b/i.test(x)).map((x) => clip(x, 160));
}

/** The first line of prose in a review body, without the robot prefix and headings. */
export function firstLine(body: string): string | null {
  for (const l of body.replace(/\r/g, "").split("\n")) {
    const t = plain(l);
    if (t && !t.startsWith("#") && !/^blockers?\b/i.test(t)) return clip(t, 220);
  }
  return null;
}

/** The first line of real prose in a PR description: no headings, comments, tables, badges or quotes. */
export function prLead(body: string | null | undefined): string | null {
  let skipping = false;
  for (const raw of (body ?? "").replace(/\r/g, "").split("\n")) {
    const l = raw.trim();
    if (l.startsWith("<!--")) skipping = !l.includes("-->");
    else if (skipping) skipping = !l.includes("-->");
    else if (l.length > 20 && !/^[#<|>\[!`-]/.test(l)) {
      const t = plain(l);
      if (t.length > 20) return clip(t, 220);
    }
  }
  return null;
}

/** One PR's detail answer, seen from you (`login`). */
export function summarizeReviewed(node: any, login: string): Reviewed {
  const mine = ((node.reviews?.nodes ?? []) as any[])
    .filter((r) => r.author?.login?.toLowerCase() === login.toLowerCase() && ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"].includes(r.state))
    .sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt));
  // A comment after an approval does not take the approval back, so the last decision wins over the last comment.
  const pick = mine.filter((r) => r.state !== "COMMENTED").at(-1) ?? mine.at(-1);
  return {
    pr: summarize(node),
    author: node.author?.login ?? "ghost",
    state: node.state,
    headOid: node.headRefOid,
    additions: node.additions ?? 0,
    deletions: node.deletions ?? 0,
    files: node.changedFiles ?? 0,
    specter: parseScore(node.body),
    lead: prLead(node.body),
    me: pick ? { state: pick.state, at: Date.parse(pick.submittedAt), commit: pick.commit?.oid ?? null, body: pick.body ?? "", inline: pick.comments?.totalCount ?? 0 } : null,
  };
}

// --- resolution ---------------------------------------------------------------------------------------------------

export type Status = "confirm" | "failed" | "reviewing" | "queued" | "rereview" | "changes" | "commented" | "approved" | "skipped" | "done";
const ORDER: Status[] = ["confirm", "failed", "reviewing", "queued", "rereview", "changes", "commented", "approved", "skipped", "done"];

export interface Resolution {
  status: Status;
  label: string;
  colour: string;
  detail: string;
}

const WORD: Record<Verdict, string> = { approve: "approve", "request-changes": "request changes", comment: "comment", reapprove: "re-approve", skip: "skip" };
const STATE_SHORT = { APPROVED: "approved", CHANGES_REQUESTED: "changes", COMMENTED: "commented" } as const;
const STATE_WORD = { APPROVED: "approved", CHANGES_REQUESTED: "changes requested", COMMENTED: "commented" } as const;

/** The label of a proposal: what the review wants done, and with how many nitpicks. */
function proposalLabel(note: Note): string {
  const v = note.verdict ?? "comment";
  if (!note.auto) return `confirm: ${WORD[v]}`;
  if (v === "request-changes") return "ready: request changes";
  if (v === "comment") return "ready: comment";
  const nits = note.nits ?? 0;
  return nits ? `ready: approve + ${nits} nit${nits === 1 ? "" : "s"}` : "ready: approve";
}

/** Where a PR stands: waiting for a review, being reviewed, ready for your decision, or decided, and whether that still holds. */
export function resolution(e: Entry): Resolution {
  const { row, note, item, job } = e;
  const me = row?.me ?? null;
  if (row && row.state !== "OPEN")
    return { status: "done", label: `${row.state.toLowerCase()}${me ? ` · ${STATE_SHORT[me.state]}` : ""}`, colour: A.dim, detail: `${row.state === "MERGED" ? "Merged" : "Closed"}. ${me ? `You ${STATE_WORD[me.state]}.` : "You did not review it."}` };
  const head = item?.headOid ?? row?.headOid;
  // A review of an older commit says nothing about the PR as it is now.
  const current = !note?.head || !head || note.head === head;
  // A review that started after the last proposal replaces it.
  if (job?.state === "running" && (!note || job.started > note.at))
    return { status: "reviewing", label: "reviewing…", colour: A.blue, detail: `A review has been running for ${core.ago(job.started)}. It posts nothing.` };
  // A proposal newer than your last posted review is still waiting for your decision.
  if (note?.state === "proposed" && current && (!me || me.at < note.at))
    return { status: "confirm", label: proposalLabel(note), colour: A.amber, detail: note.auto ? "The review is done and nothing has been posted. Press enter to choose what to post." : "Proposed by a review session. Nothing is posted until you confirm it there." };
  if (job?.state === "failed" && item && job.head === item.headOid && !(note && current))
    return { status: "failed", label: "review failed", colour: A.red, detail: job.error ?? "The review did not finish." };
  if (item && !(note && current)) {
    const stale = !!note?.head && !current;
    return { status: "queued", label: `${stale ? "head moved: " : ""}queued${reviewer.autoOn() ? "" : " (auto off)"}`, colour: A.blue, detail: reviewer.autoOn() ? "Waiting for a review slot." : "Auto-review is off: press enter to review it now, or ctrl-t to turn auto-review on." };
  }
  if (me) {
    if (!row || me.commit !== row.headOid)
      return { status: "rereview", label: me.state === "CHANGES_REQUESTED" ? "author pushed" : "head moved", colour: A.amber, detail: `There are new commits since you ${STATE_WORD[me.state]}.` };
    if (me.state === "CHANGES_REQUESTED") return { status: "changes", label: "changes requested", colour: A.red, detail: "Waiting on the author." };
    if (me.state === "APPROVED") return { status: "approved", label: "approved", colour: A.green, detail: "Approved on the current commit." };
    return { status: "commented", label: "commented", colour: A.blue, detail: "You commented without a verdict." };
  }
  if (note?.state === "posted") {
    const v = note.verdict;
    const status: Status = v === "approve" || v === "reapprove" ? "approved" : v === "request-changes" ? "changes" : "commented";
    return { status, label: `posted: ${WORD[v ?? "comment"]}`, colour: status === "approved" ? A.green : status === "changes" ? A.red : A.blue, detail: "Posted; GitHub has not shown it yet." };
  }
  if (note) return { status: "skipped", label: "skipped", colour: A.dim, detail: note.reason ?? "Skipped by the review session." };
  return { status: "skipped", label: "no verdict", colour: A.dim, detail: "" };
}

/**
 * Nothing left for you to do: you approved it on the current head, it was merged (whatever you decided), or it was
 * closed after you approved it. These are dismissed from the board (ctrl-a shows them). A head that moved after your
 * approval is not dismissed.
 */
export function isDismissed(e: Entry): boolean {
  const r = resolution(e);
  return r.status === "approved" || (r.status === "done" && (e.row?.state === "MERGED" || e.row?.me?.state === "APPROVED"));
}

/**
 * A finished review that proposes approving and names no blocker: what alt-y approves silently in one go. A proposal
 * with nitpicks counts (approving silently leaves them out); one that requests changes or lists blockers never does.
 */
export function readyToApprove(e: Entry): boolean {
  const n = e.note;
  if (!n || resolution(e).status !== "confirm") return false;
  if (n.verdict !== "approve" && n.verdict !== "reapprove") return false;
  return !n.blockers?.length && !(n.inline ?? []).some((c) => c.kind === "blocker");
}

// --- storage ------------------------------------------------------------------------------------------------------

const DAYS = Number(process.env.CARRIOT_REVIEWS_DAYS ?? 14);
const WINDOW_MS = DAYS * 86_400_000;

export function cachedReviewed(): Reviewed[] {
  return db.getReviewedPrs().flatMap((raw) => {
    try {
      return [JSON.parse(raw) as Reviewed];
    } catch {
      return [];
    }
  });
}

function notes(): Map<string, Note> {
  const out = new Map<string, Note>();
  for (const n of db.getReviewNotes(Date.now() - WINDOW_MS))
    try {
      out.set(n.key, JSON.parse(n.data) as Note);
    } catch {}
  return out;
}

/** The list: PRs the queue says need you, PRs GitHub says you reviewed, and PRs only a note knows about yet; worst first. */
export function entries(): Entry[] {
  const rows = new Map(cachedReviewed().map((r) => [keyOf(r.pr.repo, r.pr.number), r]));
  const all = notes();
  const queue = new Map(cachedQueue().map((i) => [i.key, i]));
  const running = reviewer.jobs();
  const list: Entry[] = [];
  for (const key of new Set([...rows.keys(), ...all.keys(), ...queue.keys()])) {
    const at = parseKey(key);
    if (!at) continue;
    const row = rows.get(key) ?? null;
    const note = all.get(key) ?? null;
    const item = queue.get(key) ?? null;
    list.push({
      key,
      ...at,
      url: row?.pr.url ?? item?.url ?? `https://github.com/${at.repo}/pull/${at.number}`,
      title: row?.pr.title ?? item?.title ?? note?.title ?? key,
      author: row?.author ?? item?.author ?? note?.author ?? "?",
      row,
      note,
      item,
      job: running.get(key) ?? null,
    });
  }
  const when = (e: Entry) => (e.row ? Date.parse(e.row.pr.updatedAt) : e.item ? Date.parse(e.item.updatedAt) : (e.note?.at ?? 0));
  return list.sort((a, b) => ORDER.indexOf(resolution(a).status) - ORDER.indexOf(resolution(b).status) || when(b) - when(a));
}

// --- GitHub -------------------------------------------------------------------------------------------------------

const SEARCH = `query($q: String!) { search(query: $q, type: ISSUE, first: 100) { nodes { ... on PullRequest { id number state repository { nameWithOwner isArchived } } } } }`;

const REVIEW_FIELDS = `body state headRefOid additions deletions changedFiles author { login }
  reviews(last: 50) { nodes { author { login } state submittedAt body commit { oid } comments { totalCount } } }`;

/** What a merged or closed PR needs: no checks or threads, which no longer matter. */
const LIGHT_FIELDS = `number url title isDraft headRefName baseRefName updatedAt repository { nameWithOwner }`;

/** Open PRs get everything (checks, threads, conflicts); finished ones only what the board shows. */
export const detailQuery = (ids: { id: string; open: boolean }[]) =>
  `query {\n${ids.map(({ id, open }, i) => `  p${i}: node(id: ${JSON.stringify(id)}) { ... on PullRequest { ${open ? detailFields(id) : LIGHT_FIELDS} ${REVIEW_FIELDS} } }`).join("\n")}\n}`;

/** Node ids of PRs known by `owner/repo#number` only. */
export const lookupQuery = (keys: string[]) =>
  `query {\n${keys
    .flatMap((k, i) => {
      const at = parseKey(k);
      if (!at) return [];
      const [owner, name] = at.repo.split("/");
      return [`  n${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequest(number: ${at.number}) { id } }`];
    })
    .join("\n")}\n}`;

/**
 * Node ids for PRs known by key. `gh` exits non-zero when any one of them is gone (a renamed or deleted repo) yet still
 * prints the rest, so the answer is read whatever the exit code; the missing ones come back null.
 */
function lookupIds(keys: string[]): Record<string, string | null> {
  try {
    const p = Bun.spawnSync(["gh", "api", "graphql", "-f", `query=${lookupQuery(keys)}`], { stdout: "pipe", stderr: "ignore" });
    const data = JSON.parse(p.stdout.toString() || "{}").data ?? {};
    return Object.fromEntries(Object.entries<any>(data).map(([alias, n]) => [alias, n?.pullRequest?.id ?? null]));
  } catch {
    return {};
  }
}

export type Fetched = { ok: true; rows: Reviewed[] } | { ok: false; error: string };

/** PRs you reviewed in the window, and those a note mentions: three `gh` calls however many there are. */
export function fetchReviewed(): Fetched {
  const login = db.getSetting("gh_login") || gh(["api", "user", "--jq", ".login"])?.trim();
  if (!login) return { ok: false, error: "could not ask GitHub who you are (is gh logged in?)" };
  db.putSetting("gh_login", login);
  const since = new Date(Date.now() - WINDOW_MS).toISOString().slice(0, 10);
  const found = gh(["api", "graphql", "-f", `query=${SEARCH}`, "-f", `q=is:pr reviewed-by:${login} updated:>=${since} sort:updated-desc`]);
  if (!found) return { ok: false, error: "GitHub did not answer (is gh logged in?)" };
  const scope = owners();
  const ids = new Map<string, { id: string; open: boolean }>();
  try {
    for (const n of JSON.parse(found).data.search.nodes)
      if (n?.id && !n.repository.isArchived && (!scope || scope.has(String(n.repository.nameWithOwner).split("/")[0].toLowerCase())))
        ids.set(keyOf(n.repository.nameWithOwner, n.number), { id: n.id, open: n.state === "OPEN" });
  } catch {
    return { ok: false, error: "unexpected answer from GitHub" };
  }
  const known = notes();
  const missing = [...known.keys()].filter((k) => !ids.has(k));
  if (missing.length) {
    for (const [alias, n] of Object.entries(lookupIds(missing))) if (n) ids.set(missing[Number(alias.slice(1))], { id: n, open: true });
  }
  const rows: Reviewed[] = [];
  const all = [...ids.values()];
  for (let i = 0; i < all.length; i += 20) {
    const out = gh(["api", "graphql", "-f", `query=${detailQuery(all.slice(i, i + 20))}`]);
    if (!out) return { ok: false, error: "GitHub did not return the PR details" };
    try {
      for (const node of Object.values(JSON.parse(out).data ?? {})) if (node) rows.push(summarizeReviewed(node, login));
    } catch {
      return { ok: false, error: "unexpected answer from GitHub" };
    }
  }
  // Updated lately is not reviewed lately: keep what you reviewed in the window, and what a note mentions. Your own
  // PRs are not reviews: answering threads on them counts as one on GitHub.
  const mine = (r: Reviewed) => r.author.toLowerCase() === login.toLowerCase();
  return { ok: true, rows: rows.filter((r) => known.has(keyOf(r.pr.repo, r.pr.number)) || (!mine(r) && r.me && r.me.at >= Date.now() - WINDOW_MS)) };
}

const FRESH_MS = Number(process.env.CARRIOT_REVIEWS_FRESH_SECONDS ?? 45) * 1000;
const fetchedAt = () => Number(db.getSetting("reviews_fetched") ?? 0);
const isRefreshing = () => Date.now() - Number(db.getSetting("reviews_refreshing") ?? 0) < 60_000;

export function refresh(): Fetched {
  db.putSetting("reviews_refreshing", String(Date.now()));
  try {
    const r = fetchReviewed();
    if (r.ok) {
      db.putReviewedPrs(r.rows.map((x) => ({ key: keyOf(x.pr.repo, x.pr.number), data: JSON.stringify(x) })));
      db.putSetting("reviews_fetched", String(Date.now()));
      db.putSetting("reviews_error", "");
    } else db.putSetting("reviews_error", r.error);
    // The queue: new PRs that need you. A failure is kept for the status line and does not fail the rest.
    if (queueConfigured()) refreshQueue();
    return r;
  } finally {
    db.putSetting("reviews_refreshing", "0");
  }
}

/** Fetches unless the list is fresh; waits for another process (the watcher) that is already fetching. */
export function ensureFresh(force = false) {
  const young = () => Date.now() - fetchedAt() < (force ? 5_000 : FRESH_MS);
  if (!force && young()) return;
  for (let waited = 0; isRefreshing() && waited < 30_000; waited += 200) Bun.sleepSync(200);
  if (!young()) refresh();
}

/** With auto-review on, starts reviews for the queued PRs that have none yet (a few at a time). */
export function tickAuto(): string[] {
  const all = notes();
  return reviewer.tick(cachedQueue(), (key) => all.get(key) ?? null);
}

// --- rendering ----------------------------------------------------------------------------------------------------

const hubRoot = () => process.env.CARRIOT_NEW_CWD ?? join(import.meta.dir, "../../..");
const refOf = (e: Pick<Entry, "repo" | "number">) => prRefOf(e);

/** The merge blockers worth a tag on an open PR (CI, conflicts, threads, Specter). */
const mergeTags = (e: Entry) =>
  e.row && e.row.state === "OPEN" ? mergeBlockers(e.row.pr).filter((b) => b.level !== "info" && b.tag !== "draft") : [];

export function row(e: Entry, session?: { name: string }): string {
  const r = resolution(e);
  const tags = mergeTags(e)
    .map((b) => `${b.level === "red" ? A.red : A.amber}${b.tag}${A.reset}`)
    .join(" ");
  const score = e.row?.specter != null ? `${A.dim}${e.row.specter}/10${A.reset}` : "";
  const where = session ? `${A.blue}→ ${clip(session.name, 20)}${A.reset}` : "";
  return `${r.colour}●${A.reset} ${r.colour}${pad(clip(r.label, 26), 26)}${A.reset} ${A.bold}${pad(refOf(e), 24)}${A.reset} ${pad(clip(e.author, 14), 14)} ${pad(score, 6)} ${pad(tags, 30)} ${pad(where, 22)} ${e.title}`;
}

const ago = (ms: number) => core.ago(ms);

export function preview(e: Entry, session?: { name: string; state: string }): string {
  const r = resolution(e);
  const lines: string[] = [`${A.bold}${refOf(e)}${A.reset}  ${e.title}`];
  const facts = [
    `@${e.author}`,
    e.row ? `+${e.row.additions} −${e.row.deletions} in ${e.row.files} file${e.row.files === 1 ? "" : "s"}` : null,
    e.row?.specter != null ? `Specter ${e.row.specter}/10` : null,
    e.row ? `${e.row.state.toLowerCase()} · updated ${ago(Date.parse(e.row.pr.updatedAt))} ago` : "not fetched from GitHub yet",
  ].filter(Boolean);
  lines.push(`${A.dim}${facts.join(" · ")}${A.reset}`, `${A.dim}${e.url}${A.reset}`, "");
  lines.push(`${r.colour}${A.bold}${r.label.toUpperCase()}${A.reset}`, `${A.dim}${r.detail}${A.reset}`);
  if (session) lines.push(`${A.blue}session ${session.name}${A.reset} ${A.dim}(${session.state})${A.reset}`);
  if (e.job?.state === "failed" && r.status === "failed") lines.push(`${A.dim}ctrl-l shows the log; enter runs the review again.${A.reset}`);
  if (e.job?.state === "running") lines.push(`${A.dim}ctrl-l shows what it is doing.${A.reset}`);

  const me = e.row?.me ?? null;
  const summary = e.note?.summary ?? (me ? firstLine(me.body) : null) ?? e.row?.lead ?? null;
  if (summary) lines.push("", `${A.bold}Summary${A.reset}`, `  ${summary}`);

  const found = e.note?.blockers?.length ? e.note.blockers : me ? reviewBlockers(me.body) : [];
  if (found.length) lines.push("", `${A.bold}Blockers from the review${A.reset}`, ...found.map((b) => `  ${A.red}✗${A.reset} ${b}`));
  else if (e.note?.reason && r.status !== "skipped") lines.push("", `${A.bold}Note${A.reset}`, `  ${e.note.reason}`);

  const inline = r.status === "confirm" ? (e.note?.inline ?? []) : [];
  if (inline.length) {
    lines.push("", `${A.bold}Drafted inline comments (${inline.length})${A.reset}`);
    for (const c of inline.slice(0, 12)) lines.push(`  ${c.kind === "blocker" ? A.red + "✗" : A.dim + "·"}${A.reset} ${c.path}:${c.line} ${A.dim}${clip(c.body.replace(/\s+/g, " "), 120)}${A.reset}`);
    if (inline.length > 12) lines.push(`  ${A.dim}… ${inline.length - 12} more${A.reset}`);
  }

  if (e.row && e.row.state === "OPEN") {
    const merge = mergeBlockers(e.row.pr).filter((b) => b.tag !== "draft");
    lines.push("", `${A.bold}Merge state${A.reset}`);
    if (!merge.length) lines.push(`  ${A.green}nothing blocks it${A.reset}`);
    for (const b of merge) {
      lines.push(`  ${b.level === "red" ? A.red : b.level === "amber" ? A.amber : A.dim}${b.level === "info" ? "·" : "✗"} ${b.text}${A.reset}`);
      for (const d of b.detail.slice(0, 4)) lines.push(`      ${A.dim}${d}${A.reset}`);
    }
  }

  const others = (e.row?.pr.reviews ?? []).filter((x) => x.state !== "COMMENTED");
  if (others.length) lines.push("", `${A.bold}Reviewers${A.reset} ${A.dim}${others.map((x) => `@${x.login} ${x.state.toLowerCase().replace(/_/g, " ")}`).join(" · ")}${A.reset}`);

  if (me) {
    lines.push("", `${A.bold}Your review${A.reset} ${A.dim}${STATE_WORD[me.state]} ${ago(me.at)} ago on ${me.commit?.slice(0, 7) ?? "?"} · ${me.inline} inline comment${me.inline === 1 ? "" : "s"}${e.row && me.commit !== e.row.headOid ? ` · head is now ${e.row.headOid.slice(0, 7)}` : ""}${A.reset}`);
    const body = plain(me.body).split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 8);
    for (const l of body) lines.push(`  ${A.dim}${clip(l, 160)}${A.reset}`);
  }
  return lines.join("\n");
}

function statusLine(refreshing: boolean, hidden: number, all: boolean): string {
  const at = fetchedAt();
  const error = db.getSetting("reviews_error");
  const qerror = db.getSetting("queue_error");
  const dismissed = all ? "showing the approved and merged ones too (ctrl-r hides them)" : hidden ? `${hidden} approved or merged dismissed (ctrl-a shows them)` : "";
  const list = entries();
  const running = list.filter((e) => resolution(e).status === "reviewing").length;
  const queued = list.filter((e) => resolution(e).status === "queued").length;
  const auto = queueConfigured() ? `${reviewer.autoOn() ? `${A.green}auto-review ON${A.reset}${A.dim}` : "auto-review OFF"} (ctrl-t)${running ? ` · ${running} reviewing` : ""}${queued ? ` · ${queued} queued` : ""} · ` : "";
  return `\t${A.dim}${auto}${at ? `updated ${ago(at)} ago` : "not fetched yet"} · last ${DAYS} days${dismissed ? ` · ${dismissed}` : ""}${refreshing ? " · refreshing…" : ""}${A.reset}${error ? ` ${A.red}· last refresh failed: ${error}${A.reset}` : ""}${qerror ? ` ${A.red}· queue: ${qerror}${A.reset}` : ""}`;
}

/** The entries the board shows: without the dismissed ones unless `all`. */
export function visible(all = false): Entry[] {
  const list = entries();
  return all ? list : list.filter((e) => !isDismissed(e));
}

/** The popup's rows: `key<TAB>row`, one per entry. */
function rowLines(shown: Entry[]): string[] {
  const refs = liveRefs();
  return shown.map((e) => `${e.key}\t${row(e, sessionFor({ repo: e.repo, number: e.number, branch: e.row?.pr.branch ?? "\0" }, refs))}`);
}

function listing(refreshing: boolean, all = false): string {
  return [statusLine(refreshing, entries().length - visible().length, all), ...rowLines(visible(all))].join("\n");
}

/**
 * The entries the board shows for a typed query, matched the way the popup matches them (fzf on the row text), so a
 * key acting on "what is on screen" acts on exactly those rows. Dismissed ones are included: they match nothing that
 * acts on them anyway.
 */
export function shownFor(query: string): Entry[] {
  const list = visible(true);
  if (!query.trim()) return list;
  // `--nth`, not the popup's `--with-nth`: it matches the same field, but `--filter` then prints whole lines, keys included.
  const p = Bun.spawnSync(["fzf", `--filter=${query}`, "--ansi", "--no-sort", "--delimiter=\t", "--nth=2"], {
    stdin: new TextEncoder().encode(`${rowLines(list).join("\n")}\n`),
    stdout: "pipe",
    stderr: "ignore",
  });
  const keys = new Set(p.stdout.toString().split("\n").map((l) => l.split("\t")[0]).filter(Boolean));
  return list.filter((e) => keys.has(e.key));
}

// --- command ------------------------------------------------------------------------------------------------------

const bin = () => process.env.CARRIOT_BIN ?? "carriot";

function lookup(key: string | undefined): Entry | null {
  return entries().find((e) => e.key === key) ?? null;
}

function popup() {
  const b = bin();
  return listPopup({
    prompt: "reviews",
    header:
      "enter act on it (jump / GitHub when there is nothing to act on) · ctrl-y approve it silently · alt-y approve every ready one shown\nctrl-t auto-review · ctrl-l log · ctrl-e review session · ctrl-o GitHub · ctrl-a show approved/merged · ctrl-r refresh · esc close",
    initial: listing(Date.now() - fetchedAt() >= FRESH_MS),
    preview: `${b} reviews preview`,
    enter: `${b} reviews enter`,
    open: `${b} reviews open`,
    reload: `${b} reviews list --fzf`,
    reloadForce: `${b} reviews list --fzf --force`,
    binds: [
      `ctrl-e:become(${b} reviews review {1})`,
      `ctrl-y:become(${b} reviews approve {1})`,
      `alt-y:become(${b} reviews approve-all {q})`,
      `ctrl-a:reload-sync(${b} reviews list --fzf --cached --all)`,
      `ctrl-t:execute-silent(${b} reviews auto toggle)+reload-sync(${b} reviews list --fzf --cached)`,
      `ctrl-l:execute(${b} reviews log {1})`,
    ],
  });
}

function sessionOf(e: Entry) {
  return sessionFor({ repo: e.repo, number: e.number, branch: e.row?.pr.branch ?? "\0" }, liveRefs());
}

function jumpOrStart(e: Entry, start: boolean) {
  const session = sessionOf(e);
  const live = session ? core.resolve(session.id) : null;
  if (live) {
    const r = core.reconnect(live);
    if (r.error || !r.pane) return say(r.error ?? "could not reach that session");
    return tmux.jump(r.pane, !process.env.TMUX);
  }
  if (!start) {
    Bun.spawnSync(["open", e.url]);
    return say(`no session on ${refOf(e)}, opened it on GitHub`);
  }
  const r = core.newAgent({ prompt: `/review-pr ${e.url}`, cwd: hubRoot(), name: `review-${basename(e.repo)}-${e.number}`, skipPermissions: true, pin: tmux.HOME_SESSION, category: "review" });
  if (!r.ok || !r.pane) return say(r.message);
  tmux.jump(r.pane, !process.env.TMUX);
}

const USAGE = `usage: carriot reviews [list [--fzf|--json|--cached|--force|--all] | refresh | preview <key> | go <key> | review <key> | open <key>
                      | approve <key> | approve-all [QUERY]
                      | note <owner/repo#N | PR link> [--state proposed|posted|skipped] [--verdict approve|request-changes|comment|reapprove|skip]
                             [--summary TEXT] [--blocker TEXT]... [--reason TEXT] [--head SHA] [--title TEXT] [--author LOGIN]]`;

export interface NoteFields {
  state?: string;
  verdict?: string;
  summary?: string;
  blocker?: string[];
  reason?: string;
  head?: string;
  title?: string;
  author?: string;
}

/** A note updated with what a call gives: fields left out keep their value, `blocker` replaces the whole list. */
export function mergeNote(before: Partial<Note>, v: NoteFields, now = Date.now()): Note {
  const next: Note = {
    ...before,
    state: (v.state as NoteState) ?? before.state ?? "proposed",
    ...(v.verdict ? { verdict: v.verdict as Verdict } : {}),
    ...(v.summary ? { summary: v.summary.trim() } : {}),
    ...(v.blocker?.length ? { blockers: v.blocker.map((b) => b.trim()).filter(Boolean) } : {}),
    ...(v.reason ? { reason: v.reason.trim() } : {}),
    ...(v.head ? { head: v.head } : {}),
    ...(v.title ? { title: v.title.trim() } : {}),
    ...(v.author ? { author: v.author.replace(/^@/, "") } : {}),
    at: now,
  };
  if (next.state === "skipped" && !next.verdict) next.verdict = "skip";
  return next;
}

/** `carriot reviews note`: what a review session records about a PR (partial updates keep the rest). */
function note(args: string[]) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: { state: { type: "string" }, verdict: { type: "string" }, summary: { type: "string" }, blocker: { type: "string", multiple: true }, reason: { type: "string" }, head: { type: "string" }, title: { type: "string" }, author: { type: "string" } },
    });
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    process.exit(1);
  }
  const { values, positionals } = parsed;
  const at = parseKey(positionals[0] ?? "");
  const fail = (message: string): never => {
    console.error(message);
    process.exit(1);
  };
  if (!at) fail(`not a PR: ${positionals[0] ?? "(none)"} (use owner/repo#123 or a PR link)`);
  if (values.state && !NOTE_STATES.includes(values.state as NoteState)) fail(`--state is one of ${NOTE_STATES.join(", ")}`);
  if (values.verdict && !VERDICTS.includes(values.verdict as Verdict)) fail(`--verdict is one of ${VERDICTS.join(", ")}`);
  const key = keyOf(at!.repo, at!.number);
  let before: Partial<Note> = {};
  try {
    before = JSON.parse(db.getReviewNote(key) ?? "{}");
  } catch {}
  const next = mergeNote(before, values as NoteFields);
  db.putReviewNote(key, JSON.stringify(next));
  console.log(`noted ${key} (${next.state}${next.verdict ? `, ${next.verdict}` : ""})`);
}

export async function reviews(args: string[]) {
  const [sub, ...rest] = args;
  switch (sub) {
    case undefined:
      return popup();
    case "note":
      return note(rest);
    case "queue": {
      const r = refreshQueue();
      if (!r.ok) {
        console.error(r.error);
        process.exit(1);
      }
      console.log(`${A.bold}needs your review (${r.found.needs.length})${A.reset}`);
      for (const c of r.found.needs) console.log(`  ${pad(refOf(c), 26)} ${pad(clip(c.author, 18), 18)} ${c.title}`);
      console.log(`${A.bold}skipped (${r.found.skipped.length})${A.reset}`);
      for (const s of r.found.skipped) console.log(`  ${A.dim}${pad(refOf(s.candidate), 26)} ${pad(clip(s.candidate.author, 18), 18)} ${s.reason}${A.reset}`);
      return;
    }
    case "work": {
      const item = cachedQueue().find((i) => i.key === rest[0]) ?? reviewer.jobs().get(rest[0] ?? "")?.item;
      if (!item) {
        console.error(`${rest[0] ?? "(none)"} is not in the queue (carriot reviews queue)`);
        process.exit(1);
      }
      const r = await reviewer.work(item);
      // This slot is free: start the next queued review, if auto-review is on.
      tickAuto();
      if (!r.ok) {
        console.error(r.error);
        process.exit(1);
      }
      return console.log(JSON.stringify(r.note, null, 2));
    }
    case "auto": {
      const before = reviewer.autoOn();
      if (rest[0] === "on" || rest[0] === "off") reviewer.setAuto(rest[0] === "on");
      else if (rest[0] === "toggle") reviewer.setAuto(!before);
      // Turning it on starts the first reviews at once; just asking does nothing.
      if (reviewer.autoOn() && !before) tickAuto();
      return console.log(`auto-review is ${reviewer.autoOn() ? "on" : "off"} (up to ${reviewer.CONCURRENCY} at a time)`);
    }
    case "log": {
      const file = reviewer.logPath(rest[0] ?? "");
      if (!existsSync(file)) return console.log("No log for that PR yet.");
      Bun.spawnSync(["less", "-R", "+G", file], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
      return;
    }
    case "enter": {
      const e = lookup(rest[0]);
      if (!e) return;
      const status = resolution(e).status;
      if (status === "confirm") {
        await act(e);
        return popup();
      }
      if (status === "queued" || status === "failed") {
        reviewer.startJob(itemOf(e));
        return popup();
      }
      if (status === "reviewing") return popup();
      return jumpOrStart(e, false);
    }
    case "approve": {
      // The highlighted PR, skipping the chooser: still shown in full and confirmed with y before anything is posted.
      const e = lookup(rest[0]);
      if (e && resolution(e).status === "confirm") await approveSilently([e]);
      else await nothingToApprove(e ? `${refOf(e)} has no finished review waiting for you (${resolution(e).label}).` : "No PR highlighted.");
      return popup();
    }
    case "approve-all": {
      // Every row the popup shows for its query whose review proposes approving, in one confirmation.
      await approveSilently(shownFor(rest[0] ?? "").filter(readyToApprove));
      return popup();
    }
    case "list": {
      if (!rest.includes("--cached")) {
        ensureFresh(rest.includes("--force"));
        tickAuto();
      }
      const all = rest.includes("--all");
      if (rest.includes("--json")) return console.log(JSON.stringify(visible(all).map((e) => ({ ...e, resolution: resolution(e), dismissed: isDismissed(e) })), null, 2));
      if (rest.includes("--fzf")) return console.log(listing(false, all));
      const error = db.getSetting("reviews_error");
      if (error) console.error(`${A.red}last refresh failed: ${error}${A.reset}`);
      const refs = liveRefs();
      return console.log(visible(all).map((e) => row(e, sessionFor({ repo: e.repo, number: e.number, branch: e.row?.pr.branch ?? "\0" }, refs))).join("\n"));
    }
    case "refresh": {
      const r = refresh();
      if (!r.ok) {
        console.error(r.error);
        process.exit(1);
      }
      return console.log(`${r.rows.length} reviewed PRs`);
    }
    case "preview": {
      const e = lookup(rest[0]);
      return console.log(e ? preview(e, sessionOf(e)) : "Nothing to show.");
    }
    case "open": {
      const e = lookup(rest[0]);
      if (e) Bun.spawnSync(["open", e.url]);
      return;
    }
    case "go": {
      const e = lookup(rest[0]);
      return e ? jumpOrStart(e, false) : undefined;
    }
    case "review": {
      const e = lookup(rest[0]);
      return e ? jumpOrStart(e, true) : undefined;
    }
    default:
      console.error(USAGE);
      process.exit(1);
  }
}
