import * as db from "./db";
import type { Note } from "./reviews";

/**
 * What a person can do with a proposed review, and the exact GitHub review each choice would post: approve silently,
 * approve with the nitpicks, or request changes. Nothing here posts on its own: `submit` runs only after the board has
 * shown the payload and the person has confirmed it.
 */

export type Action = "approve-silent" | "approve-nits" | "request-changes";
export const ACTIONS: Action[] = ["approve-silent", "approve-nits", "request-changes"];

/** Every comment and review body starts with this, so the posted review reads as the same reviewer as `review-pr`. */
export const ROBOT = "🤖️";

export interface PostComment {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
}

export interface Payload {
  event: "APPROVE" | "REQUEST_CHANGES";
  body: string;
  comments: PostComment[];
  /** Comments with no line GitHub accepts: they went into the body instead. */
  folded: number;
  /** Points of the review this choice leaves out (blockers when approving). */
  leftOut: string[];
}

const when = (v: string[] | undefined) => v ?? [];

// --- anchoring ----------------------------------------------------------------------------------------------------

/**
 * The lines of the new side of a file that a review comment can be placed on: added lines and context lines inside a
 * hunk. GitHub rejects a comment on any other line ("Line could not be resolved").
 */
export function rightLines(patch: string | null | undefined): Set<number> {
  const lines = new Set<number>();
  let at = 0;
  let inHunk = false;
  const rows = (patch ?? "").split("\n");
  rows.forEach((row, i) => {
    const hunk = row.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      at = Number(hunk[1]);
      inHunk = true;
    } else if (inHunk && !row.startsWith("-") && !row.startsWith("\\")) {
      // A blank context line can come back as an empty row; the very last empty row is just the end of the text.
      if (row === "" && i === rows.length - 1) return;
      lines.add(at++);
    }
  });
  return lines;
}

/** `path` → lines, from the `files` of a PR. */
export function anchorsOf(files: { filename: string; patch?: string | null }[]): Map<string, Set<number>> {
  return new Map(files.map((f) => [f.filename, rightLines(f.patch)]));
}

// --- the payload --------------------------------------------------------------------------------------------------

const text = (s: string) => s.trim().replace(new RegExp(`^${ROBOT}\\s*`), "");
const bullet = (s: string) => `- ${s}`;

/**
 * The review a choice would post for a proposal. `anchors` says which lines a comment can go on; a comment on any other
 * line is folded into the body so nothing is lost. Approving silently posts no text at all; approving with nitpicks
 * posts the nitpicks and leaves the blockers out (they are listed in `leftOut` so the person sees what they override).
 */
export function buildPayload(action: Action, note: Partial<Note>, anchors: Map<string, Set<number>>): Payload {
  const inline = note.inline ?? [];
  const blockers = when(note.blockers);
  const inlineBlockers = inline.filter((c) => c.kind === "blocker");
  const nits = inline.filter((c) => c.kind === "nitpick");
  const lead = text(note.body ?? note.summary ?? "");

  if (action === "approve-silent") {
    const left = [...blockers, ...inlineBlockers.map((c) => `${c.path}:${c.line} ${c.body}`)];
    return { event: "APPROVE", body: "", comments: [], folded: 0, leftOut: [...new Set(left)] };
  }

  const wanted = action === "approve-nits" ? nits : inline;
  const comments: PostComment[] = [];
  const folded: string[] = [];
  for (const c of wanted) {
    const body = `${ROBOT} ${c.kind === "nitpick" ? "nitpick: " : ""}${text(c.body)}`;
    if (anchors.get(c.path)?.has(c.line)) comments.push({ path: c.path, line: c.line, side: "RIGHT", body });
    else folded.push(`\`${c.path}:${c.line}\` ${c.kind === "nitpick" ? "nitpick: " : ""}${text(c.body)}`);
  }

  if (action === "approve-nits") {
    const body = [`${ROBOT} ${lead || "Approved, with a few non-blocking notes."}`, ...(folded.length ? ["", ...folded.map(bullet)] : [])].join("\n");
    const left = [...blockers, ...inlineBlockers.map((c) => `${c.path}:${c.line} ${c.body}`)];
    return { event: "APPROVE", body, comments, folded: folded.length, leftOut: [...new Set(left)] };
  }

  // Blockers named in the review text come first; comments that could not be placed follow.
  const listed = blockers.filter((b) => !inlineBlockers.some((c) => text(c.body) === text(b)));
  const parts = [`${ROBOT} ${lead || "Changes requested."}`];
  if (listed.length) parts.push("", "**Blockers:**", ...listed.map(bullet));
  if (folded.length) parts.push("", ...folded.map(bullet));
  return { event: "REQUEST_CHANGES", body: parts.join("\n"), comments, folded: folded.length, leftOut: [] };
}

/** The label of a choice, with what it carries. */
export function label(action: Action, p: Payload): string {
  if (action === "approve-silent") return "Approve silently";
  if (action === "approve-nits") return `Approve with ${p.comments.length + p.folded} nitpick${p.comments.length + p.folded === 1 ? "" : "s"}`;
  return `Request changes (${p.comments.length + p.folded} comment${p.comments.length + p.folded === 1 ? "" : "s"})`;
}

/** What a choice would post, spelled out for the preview and the confirmation. */
export function describe(action: Action, p: Payload, repoRef: string): string {
  const out = [`${p.event === "APPROVE" ? "APPROVE" : "REQUEST CHANGES"} ${repoRef}${action === "approve-silent" ? ", no text at all" : ""}`, ""];
  if (p.body) out.push("Review text:", ...p.body.split("\n").map((l) => `  ${l}`), "");
  if (p.comments.length) {
    out.push(`Inline comments (${p.comments.length}):`);
    for (const c of p.comments) out.push(`  ${c.path}:${c.line}`, `    ${c.body}`);
    out.push("");
  }
  if (action !== "approve-silent" && !p.body && !p.comments.length) out.push("(nothing but the verdict)", "");
  if (p.folded) out.push(`${p.folded} comment${p.folded === 1 ? "" : "s"} on lines GitHub cannot take went into the text above.`, "");
  if (p.leftOut.length) out.push(`Not posted by this choice (${p.leftOut.length}):`, ...p.leftOut.map((b) => `  ✗ ${b}`), "");
  return out.join("\n").trimEnd();
}

// --- GitHub -------------------------------------------------------------------------------------------------------

function gh(args: string[], input?: string): { ok: boolean; out: string; err: string } {
  const p = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe", stdin: input === undefined ? undefined : new TextEncoder().encode(input) });
  return { ok: p.exitCode === 0, out: p.stdout.toString(), err: p.stderr.toString().trim() };
}

/** Which lines of which files a comment can go on, from the PR's files; null when GitHub cannot be read. */
export function fetchAnchors(repo: string, number: number): Map<string, Set<number>> | null {
  const r = gh(["api", "--paginate", `repos/${repo}/pulls/${number}/files?per_page=100`, "--jq", ".[] | {filename, patch} | @json"]);
  if (!r.ok) return null;
  try {
    return anchorsOf(r.out.split("\n").filter(Boolean).map((l) => JSON.parse(l)));
  } catch {
    return null;
  }
}

/** The PR's head commit and whether it is still open, right now. */
export function currentHead(repo: string, number: number): { head: string; open: boolean } | null {
  const r = gh(["pr", "view", String(number), "--repo", repo, "--json", "headRefOid,state"]);
  if (!r.ok) return null;
  try {
    const j = JSON.parse(r.out);
    return { head: j.headRefOid, open: j.state === "OPEN" };
  } catch {
    return null;
  }
}

export type Submitted = { ok: true; message: string; dryRun?: boolean } | { ok: false; message: string };

/**
 * Posts a payload as one review on the PR's current head. Refuses when the head moved since the review (the comments
 * may no longer match the code) or the PR is no longer open. `dryRun` (or CARRIOT_REVIEWS_DRY_RUN=1) checks everything and
 * posts nothing.
 */
export function submit(repo: string, number: number, reviewedHead: string | undefined, p: Payload, opts: { dryRun?: boolean } = {}): Submitted {
  const now = currentHead(repo, number);
  if (!now) return { ok: false, message: "could not read the PR on GitHub" };
  if (!now.open) return { ok: false, message: "the PR is no longer open" };
  if (reviewedHead && now.head !== reviewedHead) return { ok: false, message: `the PR moved since this review (${reviewedHead.slice(0, 7)} → ${now.head.slice(0, 7)}): review it again first` };
  const request = { commit_id: now.head, event: p.event, ...(p.body ? { body: p.body } : {}), ...(p.comments.length ? { comments: p.comments } : {}) };
  if (opts.dryRun ?? process.env.CARRIOT_REVIEWS_DRY_RUN === "1") return { ok: true, dryRun: true, message: `dry run, nothing posted: ${JSON.stringify(request)}` };
  const r = gh(["api", `repos/${repo}/pulls/${number}/reviews`, "--method", "POST", "--input", "-"], JSON.stringify(request));
  if (!r.ok) return { ok: false, message: `GitHub refused the review: ${r.err.split("\n").pop() || "unknown error"}` };
  return { ok: true, message: "posted" };
}

/** Records what happened to a proposal. */
export function recordPosted(key: string, action: Action) {
  let note: Partial<Note> = {};
  try {
    note = JSON.parse(db.getReviewNote(key) ?? "{}");
  } catch {}
  db.putReviewNote(key, JSON.stringify({ ...note, state: "posted", verdict: action === "request-changes" ? "request-changes" : "approve", at: Date.now() }));
}

/** Puts a proposal aside without posting anything: the PR leaves the list until its head moves. */
export function dismiss(key: string, reason = "dismissed") {
  let note: Partial<Note> = {};
  try {
    note = JSON.parse(db.getReviewNote(key) ?? "{}");
  } catch {}
  db.putReviewNote(key, JSON.stringify({ ...note, state: "skipped", verdict: "skip", reason, at: Date.now() }));
}
