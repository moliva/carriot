import { closeSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as db from "./db";
import { A, clip } from "./listpopup";
import * as post from "./review-post";
import * as reviewer from "./reviewer";
import type { Entry } from "./reviews";
import type { QueueItem } from "./queue";

/**
 * Acting on a proposed review: a chooser (approve silently, approve with nitpicks, request changes, review again, dismiss,
 * open on GitHub) whose preview is the exact review each choice would post, then a final y/N. Nothing is posted by
 * choosing alone.
 */

/** The PR as the review queue knows it, rebuilt from what the board has when the queue no longer lists it. */
export function itemOf(e: Entry): QueueItem {
  return e.item ?? { key: e.key, repo: e.repo, number: e.number, url: e.url, title: e.title, author: e.author, headOid: e.row?.headOid ?? e.note?.head ?? "", updatedAt: e.row?.pr.updatedAt ?? new Date().toISOString() };
}

/**
 * One key from the terminal, read from /dev/tty in raw mode. Node's stdin stream throws once fzf has handled the terminal
 * (the prompt crashed on the first key), so this reads the device directly. Without a terminal there is no answer.
 */
function readKey(): string | null {
  const stty = (...args: string[]) => Bun.spawnSync(["stty", ...args], { stdin: "inherit", stdout: "ignore", stderr: "ignore" });
  let fd: number | null = null;
  try {
    fd = openSync("/dev/tty", "r");
    stty("raw", "-echo");
    const buf = Buffer.alloc(8);
    return buf.toString("utf8", 0, readSync(fd, buf, 0, buf.length, null));
  } catch {
    return null;
  } finally {
    stty("sane");
    if (fd !== null) closeSync(fd);
  }
}

/** Asks a yes/no question; anything but `y` is a no. */
async function confirm(prompt: string): Promise<boolean> {
  process.stdout.write(prompt);
  const key = readKey();
  process.stdout.write("\n");
  return key?.toLowerCase().startsWith("y") ?? false;
}

const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const screen = (text: string) => process.stdout.write(`\x1b[2J\x1b[H${text}\n`);

type Choice = post.Action | "rerun" | "dismiss" | "github";

/** The chooser for one proposed review. Returns when the person has chosen, confirmed and seen the outcome, or backed out. */
export async function act(e: Entry): Promise<void> {
  const note = e.note;
  if (!note) return;
  const ref = `${e.repo.split("/").pop()}#${e.number}`;
  const anchors = post.fetchAnchors(e.repo, e.number);
  if (!anchors) {
    screen(`${A.red}Could not read the diff of ${ref} from GitHub, so no comment can be placed. Try again in a moment.${A.reset}`);
    return pause(2500);
  }
  const moved = (() => {
    const now = post.currentHead(e.repo, e.number);
    return now && note.head && now.head !== note.head ? `the PR moved since this review (${note.head.slice(0, 7)} → ${now.head.slice(0, 7)})` : null;
  })();

  const payloads = Object.fromEntries(post.ACTIONS.map((a) => [a, post.buildPayload(a, note, anchors)])) as Record<post.Action, post.Payload>;
  const proposed: post.Action = note.verdict === "request-changes" ? "request-changes" : (note.nits ?? 0) > 0 || (note.inline ?? []).some((c) => c.kind === "nitpick") ? "approve-nits" : "approve-silent";
  const star = (a: Choice) => (note.auto !== false && note.verdict !== "comment" && a === proposed ? `${A.amber}★${A.reset} ` : "  ");

  const dir = mkdtempSync(join(dirname(db.DB_PATH), "act-"));
  try {
    const summary = [`${A.bold}${ref}${A.reset}  ${e.title}`, `${A.dim}@${e.author}${A.reset}`, "", note.summary ? `${note.summary}\n` : "", ...(note.blockers?.length ? [`${A.bold}Blockers from the review${A.reset}`, ...note.blockers.map((b) => `  ${A.red}✗${A.reset} ${b}`), ""] : [])].join("\n");
    for (const a of post.ACTIONS) writeFileSync(join(dir, `${a}.txt`), `${summary}\n${A.bold}This would post${A.reset}\n\n${post.describe(a, payloads[a], ref)}\n`);
    writeFileSync(join(dir, "rerun.txt"), `${summary}\nReview this PR again from scratch on its current head. Nothing is posted.\n`);
    writeFileSync(join(dir, "dismiss.txt"), `${summary}\nPut this review aside without posting anything. The PR leaves the list until it changes.\n`);
    writeFileSync(join(dir, "github.txt"), `${summary}\nOpen ${e.url} in the browser.\n`);

    const order: Choice[] = [proposed, ...post.ACTIONS.filter((a) => a !== proposed), "rerun", "dismiss", "github"];
    const rows = order.map((c) => {
      const text = c === "rerun" ? "Review it again" : c === "dismiss" ? "Dismiss without posting" : c === "github" ? "Open on GitHub" : post.label(c, payloads[c]);
      return `${c}\t${star(c)}${text}`;
    });
    const fzf = Bun.spawn(
      [
        "fzf", "--ansi", "--no-sort", "--layout=reverse", "--delimiter=\t", "--with-nth=2", `--prompt=${ref} › `,
        `--header=${moved ? `${moved}: posting is blocked until it is reviewed again\n` : ""}enter chooses (you confirm before anything is posted) · esc goes back`,
        `--preview=cat ${dir}/{1}.txt`, "--preview-window=down,75%,wrap",
      ],
      { stdin: new TextEncoder().encode(`${rows.join("\n")}\n`), stdout: "pipe", stderr: "inherit" },
    );
    const chosen = ((await new Response(fzf.stdout).text()).split("\t")[0] ?? "").trim() as Choice;
    await fzf.exited;
    if (!chosen) return;

    if (chosen === "github") {
      Bun.spawnSync(["open", e.url]);
      return;
    }
    if (chosen === "dismiss") {
      post.dismiss(e.key);
      return;
    }
    if (chosen === "rerun") {
      reviewer.startJob(itemOf(e));
      return;
    }

    const payload = payloads[chosen];
    if (moved) {
      screen(`${A.red}${moved}.${A.reset}\nReview it again before posting.`);
      return pause(2500);
    }
    screen([`${A.bold}Post this review to ${ref}?${A.reset}`, `${A.dim}${e.url}${A.reset}`, "", post.describe(chosen, payload, ref)].join("\n"));
    if (!(await confirm(`\n${A.bold}Post it? [y/N] ${A.reset}`))) return;
    const r = post.submit(e.repo, e.number, note.head, payload);
    if (r.ok && !r.dryRun) post.recordPosted(e.key, chosen);
    screen(r.ok ? (r.dryRun ? `${A.amber}${clip(r.message, 400)}${A.reset}` : `${A.green}Posted to ${ref}.${A.reset}`) : `${A.red}${clip(r.message, 300)}${A.reset}`);
    await pause(r.ok && !r.dryRun ? 1200 : 3500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
