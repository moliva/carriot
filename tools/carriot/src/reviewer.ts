import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import * as core from "./core";
import * as db from "./db";
import type { QueueItem } from "./queue";
import type { Note } from "./reviews";

/**
 * Unattended reviews: for a PR that needs you, a worktree on its head and a headless Claude running your review-pr
 * skill, told never to post, with a `gh` that cannot write (review/gh). What comes back is stored as a proposed review
 * for the board; a person decides what is posted.
 */

const HUB = process.env.CARRIOT_NEW_CWD ?? join(import.meta.dir, "../../..");
const GUARD = join(import.meta.dir, "../review");
const SYSTEM = join(GUARD, "PROMPT.md");
const LOGS = join(dirname(db.DB_PATH), "reviews");

export const CONCURRENCY = Math.max(1, Number(process.env.CARRIOT_REVIEWS_CONCURRENCY ?? 2));
/** A review that runs longer than this is stopped. */
const TIMEOUT_MS = Number(process.env.CARRIOT_REVIEWS_TIMEOUT_MINUTES ?? 30) * 60_000;
/** A failed review is tried again until it has failed this many times; after that, only a person asks again. */
const MAX_ATTEMPTS = 2;

export const autoOn = () => db.getSetting("reviews_auto") === "1";
export const setAuto = (on: boolean) => db.putSetting("reviews_auto", on ? "1" : "0");

// --- jobs ---------------------------------------------------------------------------------------------------------

export interface Job {
  /** The commit under review. */
  head: string;
  state: "running" | "done" | "failed";
  pid?: number;
  started: number;
  finished?: number;
  error?: string;
  attempts: number;
  /** The PR, so a re-run works even when the queue no longer lists it. */
  item?: QueueItem;
}

const alive = (pid: number | undefined) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Jobs by PR key; one whose process is gone counts as failed. */
export function jobs(): Map<string, Job> {
  const out = new Map<string, Job>();
  for (const row of db.getReviewJobs())
    try {
      const job = JSON.parse(row.data) as Job;
      if (job.state === "running" && !alive(job.pid)) {
        job.state = "failed";
        job.error = job.error ?? "the review stopped before it finished";
        job.finished = job.finished ?? Date.now();
        db.putReviewJob(row.key, JSON.stringify(job));
      }
      out.set(row.key, job);
    } catch {}
  return out;
}

const setJob = (key: string, job: Job) => db.putReviewJob(key, JSON.stringify(job));

// --- the result ---------------------------------------------------------------------------------------------------

export interface Inline {
  path: string;
  line: number;
  kind: "blocker" | "nitpick";
  body: string;
}

export interface ReviewResult {
  verdict: "approve" | "approve-nits" | "request-changes" | "comment";
  summary: string;
  blockers: string[];
  body?: string;
  inline: Inline[];
  head?: string;
}

/** The result block at the end of an answer; null when it is missing or not what it should be. */
export function parseResult(answer: string): ReviewResult | null {
  const blocks = [...answer.matchAll(/<carriot-review>([\s\S]*?)<\/carriot-review>/g)];
  const text = blocks.at(-1)?.[1];
  if (!text) return null;
  let raw: any;
  try {
    raw = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    return null;
  }
  const verdicts = ["approve", "approve-nits", "request-changes", "comment"];
  if (!raw || !verdicts.includes(raw.verdict) || typeof raw.summary !== "string") return null;
  const inline: Inline[] = (Array.isArray(raw.inline) ? raw.inline : [])
    .filter((c: any) => c && typeof c.path === "string" && Number.isInteger(Number(c.line)) && Number(c.line) > 0 && typeof c.body === "string" && c.body.trim())
    .map((c: any) => ({ path: c.path.replace(/^\.?\//, ""), line: Number(c.line), kind: c.kind === "blocker" ? "blocker" : "nitpick", body: c.body.trim() }));
  const blockers: string[] = (Array.isArray(raw.blockers) ? raw.blockers : []).map((b: unknown) => String(b).trim()).filter(Boolean);
  // A request for changes with nothing to point at is not one: it cannot be acted on.
  if (raw.verdict === "request-changes" && !blockers.length && !inline.some((c) => c.kind === "blocker")) return null;
  return { verdict: raw.verdict, summary: raw.summary.trim(), blockers, body: typeof raw.body === "string" && raw.body.trim() ? raw.body.trim() : undefined, inline, head: typeof raw.head === "string" ? raw.head : undefined };
}

/** The proposal a result makes, as the board stores it. */
export function toNote(item: QueueItem, r: ReviewResult, head: string, now = Date.now()): Note {
  const nits = r.inline.filter((c) => c.kind === "nitpick").length;
  return {
    state: "proposed",
    verdict: r.verdict === "request-changes" ? "request-changes" : r.verdict === "comment" ? "comment" : "approve",
    summary: r.summary,
    blockers: r.blockers,
    body: r.body,
    inline: r.inline,
    nits: r.verdict === "approve-nits" || (r.verdict === "approve" && nits > 0) ? nits || 1 : 0,
    head,
    title: item.title,
    author: item.author,
    auto: true,
    at: now,
  };
}

// --- worktree and run ---------------------------------------------------------------------------------------------

function git(cwd: string, ...args: string[]): { ok: boolean; out: string } {
  const p = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  return { ok: p.exitCode === 0, out: `${p.stdout}${p.stderr}`.trim() };
}

export const reviewDir = (repo: string, number: number) => join(HUB, "sessions", `review-${basename(repo)}#${number}`, basename(repo));

/**
 * The hub's review worktree for a PR, on its head: `sessions/review-<repo>#<n>/<repo>`, detached at the commit (so a fork's
 * PR works too). Reused when it exists. Returns the directory and the commit it is on.
 */
export function ensureWorktree(item: Pick<QueueItem, "repo" | "number">): { dir: string; head: string } {
  const name = basename(item.repo);
  const base = join(HUB, ".base", name);
  if (!existsSync(base)) throw new Error(`${name} is not cloned in .base (bin/add-repo ${item.repo})`);
  const fetched = git(base, "fetch", "origin", `pull/${item.number}/head`);
  if (!fetched.ok) throw new Error(`could not fetch the PR: ${fetched.out.split("\n").pop()}`);
  const head = git(base, "rev-parse", "FETCH_HEAD").out;
  const dir = reviewDir(item.repo, item.number);
  if (existsSync(join(dir, ".git"))) {
    const moved = git(dir, "checkout", "--detach", head);
    if (!moved.ok) throw new Error(`could not move the review worktree to the PR head: ${moved.out.split("\n").pop()}`);
  } else {
    mkdirSync(dirname(dir), { recursive: true });
    const added = git(base, "worktree", "add", "--detach", dir, head);
    if (!added.ok) throw new Error(`could not create the review worktree: ${added.out.split("\n").pop()}`);
  }
  return { dir, head };
}

const TOOLS = ["Read", "Grep", "Glob", "Agent", "Skill", "TodoWrite", ...["git", "gh", "jq", "ls", "cat", "head", "tail", "wc", "grep", "rg", "find", "sort", "uniq", "echo"].map((c) => `Bash(${c}:*)`)];
const FORBIDDEN = ["Edit", "Write", "NotebookEdit", ...["push", "commit", "merge", "rebase", "reset", "clean", "config", "remote", "worktree"].map((c) => `Bash(git ${c}:*)`)];

/** The environment of a review: `gh` first on the PATH is the guard that cannot write. */
function reviewEnv(): Record<string, string | undefined> {
  const real = Bun.which("gh") ?? "gh";
  return { ...process.env, ...core.agentEnv(), CARRIOT_REAL_GH: real, PATH: `${GUARD}:${process.env.PATH ?? ""}` };
}

export const reviewMessage = (item: Pick<QueueItem, "url" | "repo" | "number" | "author">, head: string) =>
  `/review-pr ${item.url}\n\nThe checkout is at commit ${head}. Review that commit.`;

/** One headless review; the answer, or an error. The whole conversation is kept in a log next to the database. */
async function runClaude(item: QueueItem, dir: string, head: string, key: string): Promise<{ answer: string } | { error: string }> {
  mkdirSync(LOGS, { recursive: true });
  const log = logPath(key);
  writeFileSync(log, `# ${key} at ${head}, ${new Date().toISOString()}\n`);
  const args = [
    "claude", "-p", "--model", core.AGENT_MODEL, "--setting-sources", "user", "--strict-mcp-config", "--permission-mode", "dontAsk",
    "--allowedTools", TOOLS.join(","), "--disallowedTools", FORBIDDEN.join(","),
    "--append-system-prompt-file", SYSTEM, "--no-session-persistence",
  ];
  const p = Bun.spawn(args, { cwd: dir, env: reviewEnv(), stdin: new TextEncoder().encode(reviewMessage(item, head)), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => p.kill(), TIMEOUT_MS);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  appendFileSync(log, `\n## exit ${code}\n${err ? `\n## stderr\n${err}\n` : ""}\n## answer\n${out}\n`);
  if (code !== 0) return { error: `headless Claude exited ${code}${err.trim() ? `: ${err.trim().split("\n").pop()}` : ""}` };
  return { answer: out };
}

/** Reviews one PR end to end: worktree, run, parse, and store the proposal. Runs as its own process (`reviews work`). */
export async function work(item: QueueItem): Promise<{ ok: true; note: Note } | { ok: false; error: string }> {
  const prev = jobs().get(item.key);
  // startJob already counted this run when it started the process.
  const attempts = prev?.state === "running" && prev.pid !== process.pid ? prev.attempts : (prev?.attempts ?? 0) + 1;
  const job: Job = { head: item.headOid, state: "running", pid: process.pid, started: Date.now(), attempts, item };
  setJob(item.key, job);
  const fail = (error: string) => {
    setJob(item.key, { ...job, state: "failed", error, finished: Date.now() });
    return { ok: false as const, error };
  };
  try {
    const wt = ensureWorktree(item);
    job.head = wt.head;
    setJob(item.key, job);
    const r = await runClaude(item, wt.dir, wt.head, item.key);
    if ("error" in r) return fail(r.error);
    const result = parseResult(r.answer);
    if (!result) return fail("the review did not end with a result block (see the log)");
    const note = toNote(item, result, wt.head);
    db.putReviewNote(item.key, JSON.stringify(note));
    setJob(item.key, { ...job, state: "done", finished: Date.now() });
    return { ok: true, note };
  } catch (err) {
    return fail((err as Error).message);
  }
}

// --- starting them ------------------------------------------------------------------------------------------------

export const logPath = (key: string) => join(LOGS, `${key.replace(/[/#]/g, "_")}.log`);

/**
 * Starts `reviews work` for a PR as a process of its own, which outlives the caller. The job shows as running at once, so
 * nothing starts it twice while the process comes up.
 */
export function startJob(item: QueueItem) {
  const prev = jobs().get(item.key);
  const child = spawn(process.execPath, [join(import.meta.dir, "cli.ts"), "reviews", "work", item.key], { detached: true, stdio: "ignore", env: process.env });
  child.unref();
  setJob(item.key, { head: item.headOid, state: "running", pid: child.pid, started: Date.now(), attempts: (prev?.attempts ?? 0) + 1, item });
}

/**
 * Whether a PR's current head still needs a review run: nothing is recorded for it (a note without a head, from a
 * session you ran yourself, counts for any head), none is running, and a failing one is not given up on.
 */
export function wantsReview(item: QueueItem, note: Note | null, job: Job | undefined): boolean {
  if (note && (!note.head || note.head === item.headOid)) return false;
  if (job?.state === "running") return false;
  if (job?.state === "done" && job.head === item.headOid) return false;
  if (job?.state === "failed" && job.head === item.headOid && job.attempts >= MAX_ATTEMPTS) return false;
  return true;
}

/** With auto-review on, starts reviews for queued PRs up to the concurrency limit. Returns the keys it started. */
export function tick(items: QueueItem[], noteOf: (key: string) => Note | null, start: (item: QueueItem) => void = startJob): string[] {
  if (!autoOn()) return [];
  const all = jobs();
  let free = CONCURRENCY - [...all.values()].filter((j) => j.state === "running").length;
  const started: string[] = [];
  // The PRs that have waited longest first.
  for (const item of [...items].sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))) {
    if (free <= 0) break;
    if (!wantsReview(item, noteOf(item.key), all.get(item.key))) continue;
    start(item);
    started.push(item.key);
    free--;
  }
  return started;
}
