import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "carriot-test-"));
process.env.CARRIOT_DB = join(dir, "carriot.db");

const { adapt } = await import("../src/adapters/claude");
const { fileDiff, flag, isPrCreate, prArtifact } = await import("../src/pr");
const db = await import("../src/db");
const core = await import("../src/core");
const { fuzzyScore } = await import("../src/fuzzy");
const work = await import("../src/work");
const { shouldNotify, message } = await import("../src/notify");
const { isStale, STALE_AFTER_MS } = await import("../src/types");
const standing = await import("../src/standing");

const env = { TMUX_PANE: undefined };
const ev = (h: Record<string, unknown>) => adapt({ session_id: "s1", cwd: dir, permission_mode: "default", ...h }, env);

describe("claude adapter", () => {
  test("prompt submit means working, plan mode is kept for display", () => {
    const { event } = ev({ hook_event_name: "UserPromptSubmit", prompt: "fix the bug\nplease", permission_mode: "plan" });
    expect(event).toMatchObject({ state: "working", mode: "plan", detail: "fix the bug" });
  });

  test("ExitPlanMode captures the plan for review", () => {
    const { event } = ev({ hook_event_name: "PreToolUse", tool_name: "ExitPlanMode", tool_input: { plan: "# Plan\n1. do it" } });
    expect(event?.state).toBe("plan_review");
    expect(event?.artifact).toMatchObject({ kind: "plan", title: "Plan", body: "# Plan\n1. do it" });
  });

  test("ExitPlanMode falls back to planFilePath", () => {
    const p = join(dir, "plan.md");
    writeFileSync(p, "## From file");
    const { event } = ev({ hook_event_name: "PreToolUse", tool_name: "ExitPlanMode", tool_input: { planFilePath: p } });
    expect(event?.artifact?.body).toBe("## From file");
  });

  test("AskUserQuestion is a question", () => {
    const { event } = ev({ hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which?" }] } });
    expect(event).toMatchObject({ state: "question", detail: "Which?" });
  });

  test("ordinary Bash calls are ignored", () => {
    expect(ev({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } })).toEqual({});
  });

  test("gh pr create captures a preview and asks for approval", () => {
    const cmd = `gh pr create --assignee @me --title "feat: thing" --body "$(cat <<'EOF'\n## Summary\n- did it\nEOF\n)"`;
    const r = ev({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: cmd } });
    expect(r.event?.state).toBe("pr_review");
    expect(r.event?.artifact).toMatchObject({ kind: "pr", title: "feat: thing", body: "## Summary\n- did it" });
    expect((r.response as any).hookSpecificOutput.permissionDecision).toBe("ask");
  });

  test("PR gate can be disabled", () => {
    const r = adapt(
      { session_id: "s1", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "gh pr create -t x -b y" }, cwd: dir },
      { CARRIOT_PR_GATE: "0" },
    );
    expect(r.response).toBeUndefined();
    expect(r.event?.state).toBe("working");
  });

  test("background sessions ignore any inherited tmux pane", () => {
    const { event } = adapt(
      { session_id: "bg1", hook_event_name: "UserPromptSubmit", prompt: "x" },
      { CLAUDE_CODE_SESSION_KIND: "bg", TMUX_PANE: "%9" },
    );
    expect(event).toMatchObject({ background: true, pane: undefined });
  });

  test("notifications map by type", () => {
    expect(ev({ hook_event_name: "Notification", notification_type: "permission_prompt", message: "Claude needs your permission to use Bash" }).event?.state).toBe("needs_approval");
    expect(ev({ hook_event_name: "Notification", notification_type: "idle_prompt", message: "Claude is waiting for your input" }).event?.state).toBe("waiting");
    expect(ev({ hook_event_name: "Notification", notification_type: "auth_success", message: "ok" })).toEqual({});
  });

  test("Stop uses the last line of the final reply", () => {
    const { event } = ev({ hook_event_name: "Stop", last_assistant_message: "Done.\n\nShall I commit?" });
    expect(event).toMatchObject({ state: "waiting", detail: "Shall I commit?", lastMessage: "Done.\n\nShall I commit?" });
  });

  test("Stop falls back to the transcript tail", () => {
    const p = join(dir, "t.jsonl");
    writeFileSync(
      p,
      [
        JSON.stringify({ type: "user", message: { content: "hi" } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Ready to open the PR?" }] } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "x" }] } }),
      ].join("\n"),
    );
    expect(ev({ hook_event_name: "Stop", transcript_path: p }).event?.detail).toBe("Ready to open the PR?");
  });

  test("PostToolUse only unblocks, and records the created PR url", () => {
    const { event } = ev({
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "gh pr create -t x" },
      tool_response: { stdout: "https://github.com/acme/app/pull/42\n" },
    });
    expect(event).toMatchObject({ state: "working", onlyIfBlocked: true, artifactUpdate: { kind: "pr", meta: { url: "https://github.com/acme/app/pull/42" } } });
  });
});

describe("pr flag parsing", () => {
  test("detects gh pr create after cd", () => {
    expect(isPrCreate("cd /x && gh pr create -t a")).toBe(true);
    expect(isPrCreate("gh pr view 3")).toBe(false);
    expect(isPrCreate("echo 'use gh-pr-create'")).toBe(false);
  });
  test("quoted, escaped, single-quoted and bare values", () => {
    expect(flag(`gh pr create --title "a \\"b\\" c"`, ["--title"])).toBe('a "b" c');
    expect(flag(`gh pr create --title 'it is'`, ["--title"])).toBe("it is");
    expect(flag(`gh pr create --base develop --title x`, ["--base"])).toBe("develop");
    expect(flag(`gh pr create --base=develop`, ["--base"])).toBe("develop");
    expect(flag(`gh pr create -t short`, ["--title", "-t"])).toBe("short");
  });
});

describe("pr context expansion", () => {
  const repo = join(dir, "repo");
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
  let preview: ReturnType<typeof prArtifact>;

  beforeAll(() => {
    mkdirSync(repo);
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@t");
    git("config", "user.name", "t");
    git("config", "commit.gpgsign", "false");
    writeFileSync(join(repo, "a.txt"), lines.join("\n") + "\n");
    git("add", ".");
    git("commit", "-qm", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("switch", "-qc", "feat");
    lines[19] = "changed";
    writeFileSync(join(repo, "a.txt"), lines.join("\n") + "\n");
    git("commit", "-qam", "change");
    preview = prArtifact("gh pr create -t x -b y --base main", repo);
  });

  test("the preview pins the commits it was taken from", () => {
    expect(preview.meta?.baseSha).toBe(git("rev-parse", "main").stdout.toString().trim());
    expect(preview.meta?.headSha).toBe(git("rev-parse", "feat").stdout.toString().trim());
  });

  test("re-diffs a previewed file with more context", () => {
    expect(preview.diff).not.toContain("line 10\n");
    const wider = fileDiff(preview.diff!, preview.meta!, "a.txt", "a.txt", 15);
    expect(wider).toContain(" line 10\n");
    expect(wider).toContain("+changed");
  });

  test("ignores later commits on the branch", () => {
    writeFileSync(join(repo, "a.txt"), "rewritten\n");
    git("commit", "-qam", "later");
    expect(fileDiff(preview.diff!, preview.meta!, "a.txt", "a.txt", 3)).toContain("+changed");
  });

  test("refuses files outside the preview", () => {
    expect(fileDiff(preview.diff!, preview.meta!, "../../etc/passwd", "../../etc/passwd", 3)).toBeNull();
    expect(fileDiff(preview.diff!, { ...preview.meta, headSha: undefined }, "a.txt", "a.txt", 3)).toBeNull();
  });
});

describe("state store", () => {
  beforeAll(() => db.open());

  test("onlyIfBlocked leaves non-blocked sessions alone", () => {
    db.apply({ agent: "claude", sessionId: "a", state: "waiting" });
    db.apply({ agent: "claude", sessionId: "a", state: "working", onlyIfBlocked: true });
    expect(db.getSession("a")?.state).toBe("waiting");
    db.apply({ agent: "claude", sessionId: "a", state: "needs_approval", detail: "Bash: rm" });
    db.apply({ agent: "claude", sessionId: "a", state: "working", onlyIfBlocked: true });
    expect(db.getSession("a")).toMatchObject({ state: "working", detail: null });
  });

  test("a session first seen mid-turn starts as working", () => {
    db.apply({ agent: "claude", sessionId: "new", state: "working", onlyIfBlocked: true });
    expect(db.getSession("new")?.state).toBe("working");
  });

  test("state_since only moves on transitions", async () => {
    db.apply({ agent: "claude", sessionId: "b", state: "working" });
    const t0 = db.getSession("b")!.state_since;
    await Bun.sleep(5);
    db.apply({ agent: "claude", sessionId: "b", state: "working", mode: "plan" });
    expect(db.getSession("b")!.state_since).toBe(t0);
    expect(db.getSession("b")!.mode).toBe("plan");
  });

  test("artifact updates merge into the latest artifact", () => {
    db.apply({ agent: "claude", sessionId: "c", state: "pr_review", artifact: { kind: "pr", title: "t", body: "b", meta: { base: "main" } } });
    db.apply({ agent: "claude", sessionId: "c", artifactUpdate: { kind: "pr", meta: { url: "u" } } });
    expect(JSON.parse(db.latestArtifact("c", "pr")!.meta!)).toEqual({ base: "main", url: "u" });
  });

  test("ended sessions drop out of the live list and revive on new activity", () => {
    db.apply({ agent: "claude", sessionId: "d", state: "ended" });
    expect(db.liveSessions().some((s) => s.id === "d")).toBe(false);
    db.apply({ agent: "claude", sessionId: "d", state: "working" });
    expect(db.getSession("d")).toMatchObject({ state: "working", ended_at: null });
  });
});

describe("background sessions", () => {
  test("unseen background sessions are added, vanished ones end", () => {
    core.syncBackground([{ sessionId: "bg-a", name: "Fix CI", status: "busy", cwd: "/x" }]);
    expect(db.getSession("bg-a")).toMatchObject({ bg: 1, state: "working", title: "Fix CI", pane: null });
    expect(core.location(db.getSession("bg-a")!)).toBe("background");
    core.syncBackground([]);
    expect(db.getSession("bg-a")?.state).toBe("ended");
  });

  test("a known session keeps its hook-reported state when synced", () => {
    db.apply({ agent: "claude", sessionId: "bg-b", state: "plan_review", background: true });
    core.syncBackground([{ sessionId: "bg-b", status: "idle" }]);
    expect(db.getSession("bg-b")?.state).toBe("plan_review");
  });

  test("the background flag sticks once set", () => {
    db.apply({ agent: "claude", sessionId: "bg-c", state: "working", background: true });
    db.apply({ agent: "claude", sessionId: "bg-c", state: "waiting" });
    expect(db.getSession("bg-c")?.bg).toBe(1);
  });

  test("raw terminal logs reduce to the text of the last redraw", () => {
    const raw = "old frame\x1b[2J\x1b[H\x1b[38;2;215;119;87m Claude\x1b[39m\x1b[1Bready\x1b]0;title\x07\r\n\x1b[12G> OK";
    expect(core.plainLog(raw)).toBe("Claude\nready\n> OK");
  });

  test("unavailable CLI leaves rows untouched", () => {
    db.apply({ agent: "claude", sessionId: "bg-d", state: "working", background: true });
    core.syncBackground(null);
    expect(db.getSession("bg-d")?.state).toBe("working");
  });
});

describe("fuzzy find", () => {
  test("letters must appear in order", () => {
    expect(fuzzyScore("hlm", "helm-rightsize your turn")).not.toBeNull();
    expect(fuzzyScore("mlh", "helm-rightsize")).toBeNull();
  });

  test("every space-separated term must match", () => {
    expect(fuzzyScore("helm turn", "helm-rightsize your turn")).not.toBeNull();
    expect(fuzzyScore("helm plan", "helm-rightsize your turn")).toBeNull();
  });

  test("substrings and word starts outrank scattered letters", () => {
    const exact = fuzzyScore("auth", "auth-refactor plan review")!;
    const scattered = fuzzyScore("auth", "a urgent task here")!;
    expect(exact).toBeGreaterThan(scattered);
    expect(fuzzyScore("ref", "auth-refactor")!).toBeGreaterThan(fuzzyScore("ref", "carefully")!);
  });

  test("letters spread across a sentence do not match", () => {
    expect(fuzzyScore("trad", "the last activity here was a month ago")).toBeNull();
    expect(fuzzyScore("trad", "trading")).not.toBeNull();
    expect(fuzzyScore("trdg", "the trading desk")).not.toBeNull();
  });

  test("substring-only mode needs the term as typed", () => {
    expect(fuzzyScore("commit", "shall I commit?", { substringOnly: true })).not.toBeNull();
    expect(fuzzyScore("cmt", "shall I commit?", { substringOnly: true })).toBeNull();
  });

  test("matching ignores case", () => {
    expect(fuzzyScore("PR", "pr review · feat: thing")).not.toBeNull();
  });
});

describe("aging", () => {
  const day = STALE_AFTER_MS;

  const put = (id: string, state: "waiting" | "needs_approval" | "working", ageMs: number, sinceMs = ageMs) => {
    db.apply({ agent: "claude", sessionId: id, state });
    db.open()
      .query("UPDATE sessions SET updated_at = ?, state_since = ? WHERE id = ?")
      .run(Date.now() - ageMs, Date.now() - sinceMs, id);
  };

  test("no activity past the threshold makes a session idle", () => {
    expect(isStale({ updated_at: Date.now() - day - 1000 })).toBe(true);
    expect(isStale({ updated_at: Date.now() - 3600_000 })).toBe(false);
  });

  test("idle sessions sort after active ones, even when they need you", () => {
    put("age-old-blocked", "needs_approval", 3 * day);
    put("age-fresh-wait", "waiting", 3600_000);
    const ids = core.sorted().map((s) => s.id).filter((id) => id.startsWith("age-"));
    expect(ids).toEqual(["age-fresh-wait", "age-old-blocked"]);
  });

  test("sort order flips within a group", () => {
    put("age-wait-2h", "waiting", 2 * 3600_000);
    put("age-wait-5h", "waiting", 5 * 3600_000);
    const pick = (order: "oldest" | "newest") =>
      core.sorted(order).map((s) => s.id).filter((id) => id === "age-wait-2h" || id === "age-wait-5h");
    expect(pick("oldest")).toEqual(["age-wait-5h", "age-wait-2h"]);
    expect(pick("newest")).toEqual(["age-wait-2h", "age-wait-5h"]);
  });
});

describe("resume", () => {
  test("SessionEnd records why the session ended, and the launch directory sticks", () => {
    const end = adapt({ session_id: "r-1", hook_event_name: "SessionEnd", reason: "prompt_input_exit" }, { CLAUDE_PROJECT_DIR: "/proj" });
    expect(end.event).toMatchObject({ state: "ended", endReason: "exited", projectDir: "/proj" });
    expect(adapt({ session_id: "r-1", hook_event_name: "SessionEnd", reason: "clear" }, {}).event?.endReason).toBe("clear");
    expect(adapt({ session_id: "r-1", hook_event_name: "SessionEnd", reason: "other" }, {}).event?.endReason).toBe("lost");
    expect(adapt({ session_id: "r-1", hook_event_name: "SessionEnd" }, {}).event?.endReason).toBe("lost");
  });

  test("ended rows keep their reason until revived; /clear ones are not offered", () => {
    db.apply({ agent: "claude", sessionId: "r-exit", state: "ended", endReason: "exited", projectDir: "/p" });
    db.apply({ agent: "claude", sessionId: "r-clear", state: "ended", endReason: "clear" });
    db.apply({ agent: "claude", sessionId: "r-lost", state: "working" });
    db.markEnded(["r-lost"], "lost");
    const ids = db.endedSessions(3600_000).map((s) => s.id);
    expect(ids).toContain("r-exit");
    expect(ids).toContain("r-lost");
    expect(ids).not.toContain("r-clear");
    expect(db.getSession("r-exit")).toMatchObject({ end_reason: "exited", project_dir: "/p" });
    db.apply({ agent: "claude", sessionId: "r-exit", state: "waiting" });
    expect(db.getSession("r-exit")).toMatchObject({ state: "waiting", end_reason: null, project_dir: "/p" });
  });

  test("a late exit hook does not overwrite a recorded close", () => {
    db.apply({ agent: "claude", sessionId: "r-closing", state: "working" });
    db.markEnded(["r-closing"], "closed");
    db.apply({ agent: "claude", sessionId: "r-closing", state: "ended", endReason: "lost" });
    expect(db.getSession("r-closing")?.end_reason).toBe("closed");
  });

  test("markEnded never overwrites how an already-ended session ended", () => {
    db.apply({ agent: "claude", sessionId: "r-closed", state: "working" });
    db.markEnded(["r-closed"], "closed");
    db.markEnded(["r-closed"], "lost");
    expect(db.getSession("r-closed")?.end_reason).toBe("closed");
  });

  test("only lost sessions are resumed in bulk, oldest first", () => {
    const lost = core.lostSessions().map((s) => s.id);
    expect(lost).toContain("r-lost");
    expect(lost).not.toContain("r-closed");
    expect(lost).not.toContain("r-exit");
  });

  test("launch directory falls back to the conversation file", () => {
    const home = mkdtempSync(join(tmpdir(), "carriot-home-"));
    const projects = join(home, ".claude/projects/-work");
    mkdirSync(projects, { recursive: true });
    writeFileSync(join(projects, "r-file.jsonl"), `${JSON.stringify({ type: "user", cwd: "/work/root" })}\n`);
    db.apply({ agent: "claude", sessionId: "r-file", state: "working", cwd: "/work/root/sessions/X/repo" });
    const prev = process.env.HOME;
    process.env.HOME = home;
    try {
      expect(core.launchDir(db.getSession("r-file")!)).toBe("/work/root");
    } finally {
      process.env.HOME = prev;
    }
  });
});

describe("hook entry", () => {
  test("empty stdin is ignored", () => {
    expect(core.handle("claude", "", (p) => adapt(p, env))).toBeUndefined();
    expect(core.handle("claude", " \n", (p) => adapt(p, env))).toBeUndefined();
  });

  test("the PR gate still asks when the store write fails", () => {
    const broken = { agent: null, sessionId: "gate-broken", state: "pr_review" } as any;
    const ask = { hookSpecificOutput: { permissionDecision: "ask" } };
    expect(core.handle("claude", "{}", () => ({ event: broken, response: ask }))).toBe(ask);
    expect(db.getSession("gate-broken")).toBeNull();
  });

  test("store failures without a response still surface", () => {
    const broken = { agent: null, sessionId: "plain-broken", state: "working" } as any;
    expect(() => core.handle("claude", "{}", () => ({ event: broken }))).toThrow();
  });
});

describe("palette", () => {
  test("state colours stay within the 16 theme colours so terminal themes recolour them", async () => {
    const { COLOUR, ansiFg } = await import("../src/palette");
    for (const n of Object.values(COLOUR)) expect(n).toBeLessThan(16);
    expect(ansiFg(1)).toBe("\x1b[31m");
    expect(ansiFg(8)).toBe("\x1b[90m");
  });
});

describe("notifications", () => {  const row = (state: string, detail: string | null = null) => ({ state, detail }) as any;

  test("only a move into a state that needs you notifies", () => {
    expect(shouldNotify(row("working"), row("needs_approval"), "all")).toBe(true);
    expect(shouldNotify(row("working"), row("waiting"), "all")).toBe(true);
    expect(shouldNotify(row("needs_approval"), row("needs_approval"), "all")).toBe(false);
    expect(shouldNotify(row("waiting"), row("working"), "all")).toBe(false);
  });

  test("new and resumed sessions stay quiet", () => {
    expect(shouldNotify(null, row("waiting"), "all")).toBe(false);
    expect(shouldNotify(row("ended"), row("waiting"), "all")).toBe(false);
  });

  test("modes: blocked skips your-turn, off silences everything", () => {
    expect(shouldNotify(row("working"), row("waiting"), "blocked")).toBe(false);
    expect(shouldNotify(row("working"), row("plan_review"), "blocked")).toBe(true);
    expect(shouldNotify(row("working"), row("question"), "off")).toBe(false);
  });

  test("the message says what is needed", () => {
    expect(message(row("needs_approval", "Bash: rm -rf dist"))).toMatchObject({ subtitle: "Needs approval", body: "Bash: rm -rf dist", urgent: true });
    expect(message(row("pr_review", "PR: feat: thing"))).toMatchObject({ subtitle: "PR ready for review", body: "feat: thing" });
    expect(message(row("waiting", "Shall I commit?"))).toMatchObject({ subtitle: "Your turn", urgent: false });
  });
});

describe("tickets and PRs", () => {
  const pr = (over: Partial<import("../src/work").PrStatus> = {}) => ({
    number: 7, url: "u", title: "t", state: "OPEN" as const, draft: false,
    checks: { failed: 0, pending: 0, passed: 3, total: 3 }, review: "REVIEW_REQUIRED", activity: 1, ...over,
  });

  test("ticket ids come from the session folder, else the branch", () => {
    expect(work.ticketFrom("/h/carriot/sessions/BEPLAT-6321/infra", "x")).toBe("BEPLAT-6321");
    expect(work.ticketFrom("/h/carriot", "miguel-o/beplat-8049-retune-monitor")).toBe("BEPLAT-8049");
    expect(work.ticketFrom("/h/carriot/sessions/review-infra#9668/infra", "HEAD")).toBeNull();
    expect(work.reviewedPr("/h/carriot/sessions/review-infra#9668/infra")).toBe(9668);
  });

  test("repo comes from ssh or https remotes", () => {
    expect(work.repoFromRemote("git@github.com:acme/infra.git")).toBe("acme/infra");
    expect(work.repoFromRemote("https://github.com/acme/infra")).toBe("acme/infra");
  });

  test("check rollups count failures, pending and passes across both check kinds", () => {
    expect(
      work.summarizeChecks([
        { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" },
        { __typename: "CheckRun", status: "COMPLETED", conclusion: "SKIPPED" },
        { __typename: "CheckRun", status: "IN_PROGRESS", conclusion: null },
        { __typename: "StatusContext", state: "FAILURE" },
      ]),
    ).toEqual({ failed: 1, pending: 1, passed: 2, total: 4 });
  });

  test("mergeability gate checks are not CI", () => {
    expect(work.summarizeChecks([{ __typename: "CheckRun", name: "PR is mergeable: main", status: "COMPLETED", conclusion: "FAILURE" }])).toEqual({
      failed: 0, pending: 0, passed: 0, total: 0,
    });
  });

  test("the work directory falls back to the last session folder in the conversation", () => {
    const t = join(dir, "work-transcript.jsonl");
    writeFileSync(t, [JSON.stringify({ cwd: "/h/carriot/sessions/BEPLAT-1/infra" }), JSON.stringify({ cwd: "/h/carriot" })].join("\n"));
    expect(work.workDir("/h/carriot", t)).toBe("/h/carriot/sessions/BEPLAT-1/infra");
    expect(work.workDir("/h/carriot/sessions/X/repo", t)).toBe("/h/carriot/sessions/X/repo");
  });

  test("activity ignores you and noisy automation", () => {
    const s = work.summarizePr(
      {
        number: 1, url: "u", title: "t", state: "OPEN", isDraft: false, reviewDecision: "CHANGES_REQUESTED", statusCheckRollup: [],
        comments: [{ author: { login: "github-actions" } }, { author: { login: "me" } }, { author: { login: "alice" } }],
        reviews: [{ author: { login: "specterv2" } }, { author: { login: "renovate[bot]" } }],
      },
      "me",
    );
    expect(s.activity).toBe(2);
    expect(s.review).toBe("CHANGES_REQUESTED");
  });

  test("PR references read repo#number and the line lets callers wrap the reference", () => {
    expect(work.prRef(pr({ repo: "acme/infra" }))).toBe("infra#7");
    expect(work.prLine(pr({ repo: "acme/infra" }), (r) => `[${r}]`)).toStartWith("[infra#7] · open · CI 3/3 passed");
  });

  test("Linear links in PR text give ticket URLs and the workspace", () => {
    const links = work.linearLinks([
      "Fixes https://linear.app/acme/issue/BEPLAT-6321/fix-the-selectors",
      null,
      "see https://linear.app/acme/issue/beplat-6214 and https://linear.app/acme/issue/BEPLAT-6321 again",
    ]);
    expect(links).toEqual([
      { id: "BEPLAT-6321", url: "https://linear.app/acme/issue/BEPLAT-6321", workspace: "acme" },
      { id: "BEPLAT-6214", url: "https://linear.app/acme/issue/BEPLAT-6214", workspace: "acme" },
    ]);
    expect(work.ticketUrl("BEPLAT-1", null, "acme")).toBe("https://linear.app/acme/issue/BEPLAT-1");
    expect(work.ticketUrl("BEPLAT-1", "https://x", "acme")).toBe("https://x");
    expect(work.ticketUrl("BEPLAT-1", null, null)).toBeNull();
  });

  test("a learned ticket URL survives a refresh without a Linear key", () => {
    db.setTicketUrl("LINK-1", "https://linear.app/acme/issue/LINK-1");
    db.putTicket({ id: "LINK-1", title: null, status: null, url: null });
    expect(db.getTicket("LINK-1")?.url).toBe("https://linear.app/acme/issue/LINK-1");
    db.putSetting("linear_workspace", "acme");
    expect(core.ticketLink("OTHER-9")).toBe("https://linear.app/acme/issue/OTHER-9");
  });

  test("the first look is a quiet baseline", () => {
    expect(work.diffPr(null, pr({ checks: { failed: 2, pending: 0, passed: 0, total: 2 } }))).toEqual({ attention: null, notify: null });
  });

  test("CI failing, changes requested and new comments flag the session", () => {
    expect(work.diffPr(pr(), pr({ checks: { failed: 1, pending: 0, passed: 2, total: 3 } })).attention).toBe("CI failing");
    expect(work.diffPr(pr(), pr({ review: "CHANGES_REQUESTED" })).attention).toBe("changes requested");
    expect(work.diffPr(pr(), pr({ activity: 3 })).attention).toBe("2 new comments");
  });

  test("approval and merge notify without flagging", () => {
    expect(work.diffPr(pr(), pr({ review: "APPROVED" }))).toEqual({ attention: null, notify: { subtitle: "PR approved", urgent: false } });
    expect(work.diffPr(pr(), pr({ state: "MERGED" }))).toEqual({ attention: null, notify: { subtitle: "PR merged", urgent: false } });
  });

  test("badges summarise CI and review", () => {
    expect(work.prBadge(pr({ review: "CHANGES_REQUESTED" }))).toMatchObject({ text: "#7 ✓ changes", tone: "bad" });
    expect(work.prBadge(pr({ repo: "acme/infra", review: "APPROVED" }))).toMatchObject({ ref: "infra#7", rest: " ✓ approved", text: "infra#7 ✓ approved" });
    expect(work.prBadge(pr({ checks: { failed: 0, pending: 2, passed: 1, total: 3 } })).tone).toBe("pending");
  });

  test("attention puts a session first and your next prompt clears it", () => {
    db.apply({ agent: "claude", sessionId: "att-1", state: "waiting" });
    db.open().query("UPDATE sessions SET updated_at = ?, state_since = ? WHERE id = 'att-1'").run(Date.now() - 3 * 86400_000, Date.now() - 3 * 86400_000);
    db.setAttention("att-1", "CI failing");
    expect(db.getSession("att-1")).toMatchObject({ attention: "CI failing" });
    expect(isStale(db.getSession("att-1")!)).toBe(false);
    expect(core.sorted()[0].id).toBe("att-1");
    db.apply({ agent: "claude", sessionId: "att-1", state: "working", prompt: "fix the CI" });
    expect(db.getSession("att-1")?.attention).toBeNull();
  });
});

describe("opening tab", () => {
  test("a PR preview that has not been created yet is pending, whatever the agent state", () => {
    db.apply({ agent: "claude", sessionId: "tab-1", state: "waiting", artifact: { kind: "pr", title: "t", body: "b", meta: { base: "main" } } });
    expect(core.prPending(db.getSession("tab-1")!)).toBe(true);
    db.apply({ agent: "claude", sessionId: "tab-1", artifactUpdate: { kind: "pr", meta: { url: "https://github.com/acme/app/pull/1" } } });
    expect(core.prPending(db.getSession("tab-1")!)).toBe(false);
    db.apply({ agent: "claude", sessionId: "tab-2", state: "waiting" });
    expect(core.prPending(db.getSession("tab-2")!)).toBe(false);
  });
});

describe("tmux server restarts", () => {
  test("a server counts as gone only when its process is gone or no longer tmux", async () => {
    const { serverGone } = await import("../src/tmux");
    expect(serverGone("999999")).toBe(true);
    expect(serverGone(String(process.pid))).toBe(true);
    const live = Bun.spawnSync(["tmux", "display-message", "-p", "#{pid}"], { stdout: "pipe", stderr: "ignore" });
    if (live.exitCode === 0) expect(serverGone(live.stdout.toString().trim())).toBe(false);
  });
});

describe("scout notes", () => {
  test("one note per session and kind; the latest replaces it", () => {
    db.putNote("s-note", "need", "waiting:1", "Approve the force-push");
    db.putNote("s-note", "need", "waiting:2", "Review the PR");
    db.putNote("s-note", "answer", null, "{}");
    expect(db.getNote("s-note", "need")).toMatchObject({ key: "waiting:2", body: "Review the PR" });
    expect(db.getNote("s-note", "answer")?.body).toBe("{}");
    expect(db.getNote("other", "need")).toBeNull();
  });

  test("a needs-you line goes stale when the session changes state", async () => {
    const { needKey } = await import("../src/scout");
    const row = { state: "waiting", state_since: 5 } as Parameters<typeof needKey>[0];
    expect(needKey(row)).toBe("waiting:5");
    expect(needKey({ ...row, state: "question" })).not.toBe(needKey(row));
  });
});

describe("daily brief", () => {
  test("dayKey is the local calendar day", async () => {
    const { dayKey } = await import("../src/scout");
    expect(dayKey(new Date(2026, 10, 4, 0, 5).getTime())).toBe("2026-11-04");
    expect(dayKey(new Date(2026, 10, 3, 23, 59).getTime())).toBe("2026-11-03");
  });

  test("a start from another day says which day", async () => {
    const { when } = await import("../src/scout");
    const now = new Date(2026, 10, 4, 9, 0).getTime();
    const sameDay = when(new Date(2026, 10, 4, 7, 30).getTime(), now);
    const friday = when(new Date(2026, 10, 1, 18, 42).getTime(), now);
    expect(sameDay).not.toMatch(/[A-Za-z]{3}/);
    expect(friday).toMatch(/^\S+ /);
    expect(friday).not.toBe(sameDay);
  });
});

describe("spawner note", () => {
  const spawner = { id: "3c0808e4-x", name: null, title: null, cwd: "/x/sessions/BEPLAT-1/repo", pane: "%331" } as NonNullable<Parameters<typeof core.withSpawnerNote>[1]>;

  test("no spawner leaves the prompt alone", () => {
    expect(core.withSpawnerNote("/carriot:new BEPLAT-1", null)).toBe("/carriot:new BEPLAT-1");
  });

  test("a spawner without a pane leaves the prompt alone", () => {
    expect(core.withSpawnerNote("/carriot:new BEPLAT-1", { ...spawner, pane: null })).toBe("/carriot:new BEPLAT-1");
  });

  test("names the spawner's pane and keeps the slash command first", () => {
    const out = core.withSpawnerNote("/carriot:new BEPLAT-1", spawner);
    expect(out.startsWith("/carriot:new BEPLAT-1\n")).toBe(true);
    expect(out).toContain("tmux pane %331");
    expect(out).toContain("BEPLAT-1/repo");
  });
});

describe("session categories", () => {
  const cat = require("../src/category") as typeof import("../src/category");
  const alfred = require("../src/alfred") as typeof import("../src/alfred");
  const apply = (id: string, over: Record<string, unknown> = {}) => {
    db.apply({ agent: "claude", sessionId: id, state: "waiting", ...over });
    return db.getSession(id)!;
  };

  test("names and common synonyms parse; anything else does not", () => {
    expect(cat.CATEGORIES).toEqual(["dev", "review", "alert", "misc"]);
    expect(cat.parseCategory(" Review ")).toBe("review");
    expect(cat.parseCategory("implementation")).toBe("dev");
    expect(cat.parseCategory("impl")).toBe("dev");
    expect(cat.parseCategory("other")).toBe("misc");
    expect(cat.parseCategory("bogus")).toBeNull();
    expect(cat.parseCategory("")).toBeNull();
    expect(cat.parseCategory(undefined)).toBeNull();
  });

  test("the first prompt gives away a review, a ticket start or an alert, and nothing else", () => {
    expect(cat.categoryFromPrompt("/review-pr https://github.com/acme/api/pull/9")).toBe("review");
    expect(cat.categoryFromPrompt("/review-queue https://github.com/pulls?q=x")).toBe("review");
    expect(cat.categoryFromPrompt("/carriot:new ABC-12\n\nscope: the api only")).toBe("dev");
    expect(cat.categoryFromPrompt("/carriot:new fix the thing")).toBeNull();
    expect(cat.categoryFromPrompt("Investigate this Datadog alert: https://app.datadoghq.com/monitors/42?group=a")).toBe("alert");
    expect(cat.categoryFromPrompt("is https://app.datadoghq.com/dashboard/x slow?")).toBeNull();
    expect(cat.categoryFromPrompt("please /review-pr this")).toBeNull();
    expect(cat.categoryFromPrompt("/multi-review")).toBeNull();
    expect(cat.categoryFromPrompt("")).toBeNull();
    expect(cat.categoryFromPrompt(undefined)).toBeNull();
  });

  test("the prompt cs gives an alert session is recognised as one", () => {
    expect(cat.categoryFromPrompt(alfred.alertPrompt({ id: "42", url: "https://app.datadoghq.com/monitors/42?group=a" }))).toBe("alert");
  });

  test("the adapter reports CARRIOT_CATEGORY and what the prompt says", () => {
    const prompt = { session_id: "cat-adapt", hook_event_name: "UserPromptSubmit", prompt: "/review-pr api#9" };
    expect(adapt(prompt, { CARRIOT_CATEGORY: "alert" }).event).toMatchObject({ category: "alert", promptCategory: "review" });
    expect(adapt(prompt, { CARRIOT_CATEGORY: "bogus" }).event?.category).toBeUndefined();
    expect(adapt(prompt, { CARRIOT_CATEGORY: "" }).event?.category).toBeUndefined();
    expect(adapt({ session_id: "cat-adapt", hook_event_name: "SessionStart" }, {}).event?.promptCategory).toBeUndefined();
  });

  test("what a session was started for sticks, whatever the first prompt says", () => {
    expect(apply("cat-1", { category: "alert" }).category).toBe("alert");
    expect(apply("cat-1", { state: "working", prompt: "/review-pr x", promptCategory: "review" }).category).toBe("alert");
  });

  test("only the first prompt can tag a session, and only once", () => {
    expect(apply("cat-2").category).toBeNull();
    expect(apply("cat-2", { state: "working", prompt: "/review-pr x", promptCategory: "review" }).category).toBe("review");
    expect(apply("cat-2", { state: "working", prompt: "/carriot:new ABC-1", promptCategory: "dev" }).category).toBe("review");
    apply("cat-3", { state: "working", prompt: "what is this repo?" });
    expect(apply("cat-3", { state: "working", prompt: "/review-pr x", promptCategory: "review" }).category).toBeNull();
  });

  test("tagging by hand replaces the category, and clearing lets it follow the work again", () => {
    apply("cat-4", { category: "alert" });
    db.setCategory("cat-4", "review");
    expect(core.categoryOf(db.getSession("cat-4")!)).toBe("review");
    db.setCategory("cat-4", null);
    expect(core.categoryOf(db.getSession("cat-4")!)).toBe("misc");
  });

  test("untagged, a review folder is a review, a ticket is dev work, and anything else is misc", () => {
    expect(core.categoryOf(apply("cat-5", { cwd: "/hub/sessions/review-api#9/api" }))).toBe("review");
    const dev = apply("cat-6", { cwd: "/hub" });
    expect(core.categoryOf(dev)).toBe("misc");
    db.putWork({ session_id: "cat-6", repo: "acme/api", branch: "me/abc-1-x", ticket: "ABC-1", pr: null });
    expect(core.categoryOf(dev)).toBe("dev");
    expect(core.categoryOf(apply("cat-7", { cwd: "/hub/sessions/review-api#9/api", category: "dev" }))).toBe("dev");
  });

  test("sessions group by category in a fixed order, empty groups left out, each keeping its own order", () => {
    const rows = [
      { id: "a", c: "misc" },
      { id: "b", c: "review" },
      { id: "c", c: "dev" },
      { id: "d", c: "review" },
    ] as { id: string; c: import("../src/category").Category }[];
    const groups = cat.groupByCategory(rows, (r) => r.c).map(([c, items]) => [c, items.map((r) => r.id)]);
    expect(groups).toEqual([["dev", ["c"]], ["review", ["b", "d"]], ["misc", ["a"]]]);
    expect(cat.groupByCategory([], () => "dev")).toEqual([]);
  });

  test("the kind filter cycles through every category and back to all", () => {
    const seen: (string | null)[] = [];
    let f: import("../src/category").Category | null = null;
    for (let i = 0; i <= cat.CATEGORIES.length; i++) seen.push((f = cat.nextFilter(f)));
    expect(seen).toEqual(["dev", "review", "alert", "misc", null]);
  });

  test("retagging cycles through every category and comes back", () => {
    let c: import("../src/category").Category = "dev";
    const seen: string[] = [c];
    for (let i = 0; i < cat.CATEGORIES.length; i++) seen.push((c = cat.nextCategory(c)));
    expect(seen).toEqual(["dev", "review", "alert", "misc", "dev"]);
  });
});

describe("reins list groups", () => {
  const { listGroups } = require("../src/reins") as typeof import("../src/reins");
  const row = (id: string, over: Record<string, unknown> = {}) =>
    ({ id, agent: "claude", name: id, title: null, cwd: "/hub", state: "waiting", mode: null, attention: null, category: null, updated_at: Date.now(), ended_at: null, end_reason: null, ...over }) as any;
  const DAY = 24 * 3600_000;
  const rows = [
    row("blocked", { state: "needs_approval" }),
    row("turn", { state: "waiting" }),
    row("busy", { state: "working" }),
    row("planning", { state: "working", mode: "plan" }),
    row("idle-waiting", { state: "waiting", updated_at: Date.now() - 3 * DAY }),
    row("idle-working", { state: "working", updated_at: Date.now() - 3 * DAY }),
    row("lost", { state: "ended", end_reason: "lost", ended_at: Date.now() - 3600_000 }),
  ];

  test("every session lands in exactly one group, and idle ones are not dropped", () => {
    const groups = listGroups(rows);
    expect(groups.flatMap((g) => g.items.map((s: any) => s.id)).sort()).toEqual(rows.map((r) => r.id).sort());
  });

  test("by state: needs you, your turn, working and planning, idle, then lost", () => {
    const byTitle = Object.fromEntries(listGroups(rows).map((g) => [g.title.split(" · ")[0], g.items.map((s: any) => s.id)]));
    expect(byTitle).toEqual({
      "NEEDS YOU": ["blocked"],
      "YOUR TURN": ["turn"],
      WORKING: ["busy", "planning"],
      IDLE: ["idle-waiting", "idle-working"],
      LOST: ["lost"],
    });
  });
});

describe("alfred workflow", () => {
  const alfred = require("../src/alfred") as typeof import("../src/alfred");
  const session = (over: Record<string, unknown> = {}) =>
    ({ id: "id-1", agent: "claude", name: "drift-fix", title: null, cwd: "/hub/sessions/ABC-12/api", state: "waiting", mode: null, detail: null, last_prompt: null, last_message: null, started_at: 0, updated_at: Date.now(), state_since: Date.now() - 120_000, ended_at: null, bg: 0, end_reason: null, project_dir: null, tmux_server: null, tmux_target: "main:1", attention: null, attention_since: null, ...over }) as any;
  const pr = { repo: "acme/api", number: 321, url: "https://github.com/acme/api/pull/321", title: "fix(drift): route alerts by owner", state: "OPEN", draft: false, checks: { failed: 0, pending: 0, passed: 3, total: 3 }, review: "APPROVED", activity: 0 } as any;
  const entry = (over: Record<string, unknown> = {}) => ({
    s: session(), ticket: "ABC-12", ticketTitle: "Route drift alerts", ticketStatus: "In Progress", ticketUrl: "https://linear.app/acme/issue/ABC-12", branch: "me/abc-12-drift", repo: "api", pr, category: "dev" as import("../src/category").Category, mentioned: [], ...over,
  });

  test("a row says what kind of work the session is, and the category is searchable", () => {
    expect(alfred.toItem(entry({ category: "review" })).subtitle).toContain("your turn 2m · review · ABC-12");
    const entries = [entry({ category: "review", ticketTitle: "Route drift", pr: null }), entry({ s: session({ id: "id-2", name: "other", cwd: "/hub" }), category: "alert", ticket: null, ticketTitle: null, branch: null, repo: null, pr: null })];
    expect(alfred.search(entries, "alert").map((e) => e.s.id)).toEqual(["id-2"]);
    expect(alfred.search(entries, "review").map((e) => e.s.id)).toEqual(["id-1"]);
  });

  test("acting on selected text jumps to the session already on it, else starts what it asks for, else runs it as a prompt", () => {
    const running = [entry()];
    expect(alfred.actionFor("  abc-12 \n", running)).toBe("session:id-1");
    expect(alfred.actionFor("abc-12", [])).toBe("new:ABC-12");
    expect(alfred.actionFor("see https://linear.app/acme/issue/abc-12/x please", [])).toBe("new:ABC-12");
    expect(alfred.actionFor("https://github.com/acme/api/pull/321", running)).toBe("session:id-1");
    expect(alfred.actionFor("https://github.com/acme/api/pull/321", [])).toBe("review:https://github.com/acme/api/pull/321");
    expect(alfred.actionFor("api#321", [])).toBe("review:api#321");
    expect(alfred.actionFor("https://app.datadoghq.com/monitors/42?group=a", [])).toBe("alert:https://app.datadoghq.com/monitors/42?group=a");
    expect(alfred.actionFor("  why does the drift monitor fire \n", running)).toBe("prompt:why does the drift monitor fire");
    expect(alfred.actionFor("   ", running)).toBeNull();
  });

  test("links pasted without https:// (as Slack shows them) act the same, and lookalike hosts still do not", () => {
    expect(alfred.actionFor("github.com/acme/api/pull/9", [])).toBe("review:https://github.com/acme/api/pull/9");
    expect(alfred.actionFor("linear.app/acme/issue/abc-12/some-slug", [])).toBe("new:ABC-12");
    expect(alfred.actionFor("app.datadoghq.com/monitors/42?group=a", [])).toBe("alert:https://app.datadoghq.com/monitors/42?group=a");
    expect(alfred.parseAlert("app.datadoghq.com/monitors/42")?.url).toBe("https://app.datadoghq.com/monitors/42");
    expect(alfred.parsePr("https://evil.com/github.com/acme/api/pull/9")).toBeNull();
    expect(alfred.parsePr("notgithub.com/acme/api/pull/9")).toBeNull();
    expect(alfred.parseAlert("evildatadoghq.com/monitors/42")).toBeNull();
    expect(alfred.parseAlert("https://evil.com/app.datadoghq.com/monitors/42")).toBeNull();
  });

  test("a ticket is read from a Linear link or a bare id, nothing else", () => {
    expect(alfred.parseTicket("https://linear.app/acme/issue/abc-12/some-slug")).toEqual({ id: "ABC-12", url: "https://linear.app/acme/issue/ABC-12" });
    expect(alfred.parseTicket("  abc-12 \n")).toEqual({ id: "ABC-12", url: null });
    expect(alfred.parseTicket("utf-8 is a charset")).toBeNull();
    expect(alfred.parseTicket("")).toBeNull();
  });

  test("PR links in text become repo#number", () => {
    expect(alfred.prMentions("see https://github.com/acme/api/pull/9 and https://github.com/acme/web/pull/10", null)).toEqual(["api#9", "web#10"]);
  });

  test("sessions are found by name, ticket, ticket title, PR number, PR title, repo and branch", () => {
    const entries = [entry(), entry({ s: session({ id: "id-2", name: "other", cwd: "/hub/sessions/ZZ-1/web" }), ticket: "ZZ-1", ticketTitle: "Unrelated", branch: "me/zz-1", repo: "web", pr: null })];
    for (const q of ["drift-fix", "abc-12", "ABC", "route drift", "321", "api#321", "owner", "web"]) {
      const found = alfred.search(entries, q).map((e) => e.s.id);
      expect(found).toContain(q === "web" ? "id-2" : "id-1");
    }
    expect(alfred.search(entries, "321").map((e) => e.s.id)).toEqual(["id-1"]);
    expect(alfred.search(entries, "").length).toBe(2);
  });

  test("a row shows the state, ticket, PR and how to open them", () => {
    const item = alfred.toItem(entry());
    expect(item.title).toContain("drift-fix");
    expect(item.subtitle).toContain("your turn");
    expect(item.subtitle).toContain("ABC-12 Route drift alerts");
    expect(item.subtitle).toContain("api#321");
    expect(item.arg).toBe("session:id-1");
    expect(item.mods?.cmd.arg).toBe("open:https://github.com/acme/api/pull/321");
    expect(item.mods?.alt.arg).toBe("open:https://linear.app/acme/issue/ABC-12");
  });

  test("an ended session says it resumes; without a PR or ticket the mods are off", () => {
    const item = alfred.toItem(entry({ s: session({ state: "ended", end_reason: "lost", ended_at: Date.now() - 3600_000 }), pr: null, ticket: null, ticketUrl: null }));
    expect(item.subtitle).toContain("lost 1h ago");
    expect(item.subtitle).toContain("enter resumes");
    expect(item.mods?.cmd.valid).toBe(false);
    expect(item.mods?.alt.valid).toBe(false);
  });

  test("typing a ticket offers a new session after the matches", () => {
    const items = alfred.sessionItems([entry()], "ABC-12");
    expect(items.map((i) => i.arg)).toEqual(["session:id-1", "new:ABC-12"]);
    const pasted = alfred.sessionItems([], "https://linear.app/acme/issue/ABC-99/some-slug");
    expect(pasted.map((i) => i.arg)).toEqual(["new:ABC-99"]);
  });

  test("reins is pinned first when the list is empty or looks for it, and counts who waits on you", () => {
    const waiting = entry({ s: session({ state: "needs_approval" }) });
    const all = alfred.sessionItems([entry(), waiting], "");
    expect(all[0]).toMatchObject({ title: "🏇 Reins", arg: "reins:" });
    expect(all[0].subtitle).toContain("1 session waiting on you");
    expect(all[0].mods?.ctrl.arg).toBe("open:carriot://open");
    expect(alfred.sessionItems([entry()], "rei")[0].arg).toBe("reins:");
    expect(alfred.sessionItems([entry()], "drift").map((i) => i.arg)).toEqual(["session:id-1", "prompt:drift"]);
  });

  test("any other text offers a session that runs it as its first prompt, last; a ticket or PR does not", () => {
    expect(alfred.sessionItems([entry()], "nothing-like-it").map((i) => i.arg)).toEqual(["prompt:nothing-like-it"]);
    expect(alfred.sessionItems([], "Why does the drift monitor fire?")).toEqual([
      { title: "Start a session named why-does-the", subtitle: "runs the text as its first prompt", arg: "prompt:Why does the drift monitor fire?" },
    ]);
    expect(alfred.sessionItems([], "!!!").map((i) => i.valid)).toEqual([false]);
  });

  test("a question after ? goes to the scout, and that is the whole list", () => {
    expect(alfred.scoutQuestion("  ?  api#321 ")).toBe("api#321");
    expect(alfred.scoutQuestion("drift")).toBeNull();
    expect(alfred.sessionItems([entry()], "? why is drift stuck")).toEqual([
      { title: "Ask the scout: why is drift stuck", subtitle: "answers in the scout's popup, starting it if needed", arg: "scout:why is drift stuck" },
    ]);
    expect(alfred.sessionItems([entry()], "?").map((i) => i.valid)).toEqual([false]);
    expect(alfred.go("scout:   ", "/hub")).toContain("not a question");
  });

  test("a session name is lowercase words joined by hyphens", () => {
    expect(alfred.sessionName("a-new-session-name")).toBe("a-new-session-name");
    expect(alfred.sessionName("  Fix the Thing!  ")).toBe("fix-the-thing");
    expect(alfred.sessionName("api/v2_cleanup")).toBe("api-v2-cleanup");
    expect(alfred.sessionName("--- ")).toBeNull();
  });

  test("a PR is read from a pull request link or a repo#number, nothing else", () => {
    expect(alfred.parsePr("https://github.com/acme/api/pull/321/files")).toEqual({ owner: "acme", repo: "api", number: 321, ref: "https://github.com/acme/api/pull/321" });
    expect(alfred.parsePr(" api#321 ")).toEqual({ owner: null, repo: "api", number: 321, ref: "api#321" });
    expect(alfred.parsePr("acme/api#321")).toMatchObject({ owner: "acme", repo: "api", number: 321 });
    expect(alfred.parsePr("#321")).toBeNull();
    expect(alfred.parsePr("fix api#321 later")).toBeNull();
    expect(alfred.parsePr("ABC-12")).toBeNull();
  });

  test("a pasted PR offers a review session after the sessions already on it", () => {
    const tracked = entry({ pr: { ...pr, repo: "acme/api", number: 321 } });
    for (const q of ["api#321", "https://github.com/acme/api/pull/321"])
      expect(alfred.sessionItems([tracked], q).map((i) => i.arg)).toEqual(["session:id-1", `review:${q}`]);
    expect(alfred.sessionItems([], "web#5").map((i) => i.arg)).toEqual(["review:web#5"]);
    expect(alfred.sessionItems([tracked], "https://linear.app/acme/issue/ABC-12/x").map((i) => i.arg)).toEqual(["session:id-1", "new:ABC-12"]);
  });

  test("a Datadog alert is read from a link to its monitor, nothing else", () => {
    const url = "https://app.datadoghq.com/monitors/12345678?group=env%3Aprod&from_ts=1&to_ts=2&event_id=9";
    expect(alfred.parseAlert(url)).toEqual({ id: "12345678", url });
    expect(alfred.parseAlert(`alert <${url}|Monitor name> fired.`)).toEqual({ id: "12345678", url });
    expect(alfred.parseAlert("see https://acme.datadoghq.eu/monitors/42.")).toEqual({ id: "42", url: "https://acme.datadoghq.eu/monitors/42" });
    expect(alfred.parseAlert("https://us5.datadoghq.com/monitors#42?to_ts=1")?.id).toBe("42");
    expect(alfred.parseAlert("https://app.datadoghq.com/monitors/manage")).toBeNull();
    expect(alfred.parseAlert("https://app.datadoghq.com/dashboard/abc-def-ghi")).toBeNull();
    expect(alfred.parseAlert("https://evildatadoghq.com/monitors/42")).toBeNull();
    expect(alfred.parseAlert("https://app.datadoghq.com.evil.com/monitors/42")).toBeNull();
    expect(alfred.parseAlert("http://app.datadoghq.com/monitors/42")).toBeNull();
    expect(alfred.parseAlert("monitors/42")).toBeNull();
  });

  test("a pasted alert offers an investigation after the sessions already on it", () => {
    const url = "https://app.datadoghq.com/monitors/12345678?group=env%3Aprod";
    expect(alfred.sessionItems([], url)).toEqual([
      { title: "Investigate Datadog monitor 12345678", subtitle: "opens a new agent to look into the alert", arg: `alert:${url}` },
    ]);
    const earlier = entry({ s: session({ name: "alert-12345678", last_prompt: `Investigate this Datadog alert: ${url}` }), ticket: null, ticketUrl: null, pr: null });
    expect(alfred.sessionItems([entry(), earlier], url).map((i) => i.arg)).toEqual(["session:id-1", `alert:${url}`]);
  });

  test("the alert prompt carries the link as pasted and keeps the agent read-only", () => {
    const prompt = alfred.alertPrompt({ id: "42", url: "https://app.datadoghq.com/monitors/42?group=a" });
    expect(prompt.startsWith("Investigate this Datadog alert: https://app.datadoghq.com/monitors/42?group=a\n")).toBe(true);
    expect(prompt).toContain("monitor 42");
    expect(prompt).toContain("read-only");
  });

  test("the action ignores anything it does not know", () => {
    expect(alfred.go("alert:not a link", "/hub")).toContain("not a Datadog monitor link");
    expect(alfred.go("open:file:///etc/passwd", "/hub")).toBe("");
    expect(alfred.go("whatever", "/hub")).toBe("");
    expect(alfred.go("new:not a ticket", "/hub")).toContain("not a ticket");
    expect(alfred.go("review:not a pr", "/hub")).toContain("not a PR");
    expect(alfred.go("prompt:---", "/hub")).toContain("not a session prompt");
  });
});

describe("picker and reins search refs", () => {
  test("a session's ticket and repo#PR are its refs, and a PR-only session has just the PR", () => {
    const pr = { repo: "acme/api", number: 321, url: "https://github.com/acme/api/pull/321", title: "t", state: "OPEN", draft: false, checks: { failed: 0, pending: 0, passed: 0, total: 0 }, review: null, activity: 0 };
    db.putWork({ session_id: "refs-1", repo: "acme/api", branch: "me/abc-12", ticket: "ABC-12", pr: JSON.stringify(pr) });
    db.putWork({ session_id: "refs-2", repo: "acme/api", branch: "me/x", ticket: null, pr: JSON.stringify({ ...pr, repo: null, number: 7 }) });
    expect(core.workRefs({ id: "refs-1" } as any)).toEqual(["ABC-12", "api#321"]);
    expect(core.workRefs({ id: "refs-2" } as any)).toEqual(["api#7"]);
    expect(core.workRefs({ id: "no-work" } as any)).toEqual([]);
  });

  test("the reference as typed matches the refs text", () => {
    const refs = core.workRefs({ id: "refs-1" } as any).join(" ");
    for (const q of ["abc-12", "api#321", "321", "#321"]) expect(fuzzyScore(q, refs)).not.toBeNull();
    expect(fuzzyScore("api#999", refs)).toBeNull();
  });
});

describe("standing sessions", () => {
  const pane = (p: string, window: string, mark = "", command = "node") => ({ pane: p, window, mark, command });

  test("the config is an object keyed by name, with a prompt and an optional category", () => {
    const list = standing.parseConfig(JSON.stringify({ queue: { prompt: " /review-queue https://example.test/q ", category: "review" }, watch: { prompt: "look" } }));
    expect(list).toEqual([
      { name: "queue", prompt: "/review-queue https://example.test/q", category: "review", cwd: undefined },
      { name: "watch", prompt: "look", category: undefined, cwd: undefined },
    ]);
  });

  test("a bad config says what is wrong", () => {
    expect(() => standing.parseConfig("nope")).toThrow("not valid JSON");
    expect(() => standing.parseConfig("[]")).toThrow("keyed by session name");
    expect(() => standing.parseConfig(JSON.stringify({ q: {} }))).toThrow("needs a prompt");
    expect(() => standing.parseConfig(JSON.stringify({ q: { prompt: "x", category: "urgent" } }))).toThrow("category");
    expect(() => standing.parseConfig(JSON.stringify({ "a b": { prompt: "x" } }))).toThrow("usable name");
  });

  test("a missing file points at where to create it", () => {
    expect(() => standing.loadConfig(join(dir, "absent.json"))).toThrow("absent.json");
  });

  test("a window is found by its mark, so renaming it does not lose it", () => {
    const found = standing.find("queue", [pane("%1", "pr-queue", "queue"), pane("%2", "other", "watch")], new Set(["%1"]));
    expect(found).toEqual({ kind: "live", pane: "%1" });
  });

  test("a restored window without a mark is found by its name", () => {
    expect(standing.find("queue", [pane("%1", "queue", "", "zsh")], new Set(["%1"]))).toEqual({ kind: "live", pane: "%1" });
  });

  test("a window left at a shell with no agent is dead; one still running something is live", () => {
    expect(standing.find("queue", [pane("%1", "queue", "queue", "zsh")], new Set())).toEqual({ kind: "dead", pane: "%1" });
    expect(standing.find("queue", [pane("%1", "queue", "queue", "node")], new Set())).toEqual({ kind: "live", pane: "%1" });
  });

  test("another standing session's window never matches", () => {
    expect(standing.find("queue", [pane("%2", "queue", "watch")], new Set(["%2"]))).toEqual({ kind: "none" });
    expect(standing.find("queue", [], new Set())).toEqual({ kind: "none" });
  });
});

describe("open PR blockers", () => {
  const mineMod = () => import("../src/mine");
  const ctx = (name: string, conclusion: string, extra: Record<string, unknown> = {}) => ({ __typename: "CheckRun", name, status: "COMPLETED", conclusion, ...extra });
  const node = (over: Record<string, unknown> = {}, contexts: unknown[] = [], reviews: unknown[] = [], threads: unknown[] = []) => ({
    number: 7,
    url: "https://github.com/acme/api/pull/7",
    title: "feat: thing",
    isDraft: false,
    headRefName: "me/thing",
    baseRefName: "main",
    updatedAt: "2026-12-08T00:00:00Z",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    isInMergeQueue: false,
    autoMergeRequest: null,
    repository: { nameWithOwner: "acme/api" },
    latestReviews: { nodes: reviews },
    reviewThreads: { nodes: threads },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: contexts } } } }] },
    ...over,
  });
  const approvedBySpecter = [{ author: { login: "specterv2" }, state: "APPROVED" }];
  const tags = async (n: unknown) => {
    const { summarize, blockers } = await mineMod();
    return blockers(summarize(n)).map((b) => b.tag);
  };

  test("an approved, green PR is ready", async () => {
    const { summarize, statusOf } = await mineMod();
    expect(statusOf(summarize(node({}, [ctx("Unit tests", "SUCCESS")], approvedBySpecter)))).toBe("ready");
  });

  test("conflicts with the base branch block it, and name the branch", async () => {
    const { summarize, blockers, statusOf } = await mineMod();
    const m = summarize(node({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY", baseRefName: "main" }, [], approvedBySpecter));
    expect(blockers(m)[0]).toMatchObject({ tag: "conflict", level: "red", text: "Merge conflicts with main" });
    expect(statusOf(m)).toBe("blocked");
  });

  test("failing checks block; a cancelled run beside a passing rerun does not", async () => {
    expect(await tags(node({}, [ctx("Unit tests", "FAILURE"), ctx("Lint", "CANCELLED"), ctx("Lint", "SUCCESS")], approvedBySpecter))).toEqual(["ci✗1"]);
  });

  test("with required checks, only those block; the merge gate is never CI", async () => {
    const { summarize, blockers } = await mineMod();
    const m = summarize(
      node({}, [ctx("Unit tests", "FAILURE", { isRequired: true }), ctx("Socket Security", "FAILURE", { isRequired: false }), ctx("PR is mergeable: main", "FAILURE", { isRequired: true, title: "x", summary: "y" })], approvedBySpecter),
    );
    const list = blockers(m);
    expect(list.map((b) => [b.tag, b.level])).toEqual([["ci✗1", "red"], ["opt✗1", "amber"]]);
    expect(list[0].detail).toEqual(["Unit tests"]);
  });

  test("unresolved threads, requested changes and a missing Specter approval are reported", async () => {
    const reviews = [{ author: { login: "alice" }, state: "CHANGES_REQUESTED" }];
    const threads = [
      { isResolved: false, isOutdated: false, path: "a.ts", line: 3, comments: { nodes: [{ author: { login: "alice" }, body: "rename this" }] } },
      { isResolved: true, isOutdated: false, path: "b.ts", line: 1, comments: { nodes: [{ author: { login: "bob" }, body: "done" }] } },
    ];
    expect(await tags(node({ reviewDecision: "CHANGES_REQUESTED" }, [], reviews, threads))).toEqual(["changes", "threads 1", "specter✗"]);
  });

  test("Specter's explanation from the merge gate is shown", async () => {
    const { summarize, blockers } = await mineMod();
    const m = summarize(node({ reviewDecision: "REVIEW_REQUIRED" }, [ctx("PR is mergeable: main", "FAILURE", { title: "Specter: waiting for the required review below", summary: "## Next" })]));
    const b = blockers(m).find((x) => x.tag === "specter✗");
    expect(b?.detail).toContain("Specter: waiting for the required review below");
  });

  test("a draft is a draft, not a Specter problem", async () => {
    const { summarize, statusOf } = await mineMod();
    const m = summarize(node({ isDraft: true, reviewDecision: "REVIEW_REQUIRED" }));
    expect(statusOf(m)).toBe("draft");
    expect(await tags(node({ isDraft: true }))).toEqual(["draft"]);
  });

  test("Specter approved but a person must still approve", async () => {
    expect(await tags(node({ reviewDecision: "REVIEW_REQUIRED" }, [], approvedBySpecter))).toEqual(["review"]);
  });

  test("blocked by rules nothing else explains is not called ready", async () => {
    const { summarize, statusOf } = await mineMod();
    expect(statusOf(summarize(node({ mergeStateStatus: "BLOCKED" }, [], approvedBySpecter)))).toBe("attention");
  });

  test("a session is matched by PR number, else by branch", async () => {
    const { summarize, sessionFor } = await mineMod();
    const m = summarize(node());
    const ref = (id: string, over: Record<string, unknown>) => ({ id, name: id, state: "waiting", repo: "acme/api", branch: null, pr: null, ...over });
    expect(sessionFor(m, [ref("by-branch", { branch: "me/thing" }), ref("by-pr", { pr: 7 })])?.id).toBe("by-pr");
    expect(sessionFor(m, [ref("by-branch", { branch: "me/thing" })])?.id).toBe("by-branch");
    expect(sessionFor(m, [ref("other-repo", { repo: "acme/web", pr: 7 })])).toBeUndefined();
  });

  test("the stored list is replaced as a whole, so merged PRs drop out", async () => {
    const { summarize, cachedPrs, keyOf } = await mineMod();
    const a = summarize(node({ number: 1 }));
    const b = summarize(node({ number: 2 }));
    db.putMinePrs([a, b].map((m) => ({ key: keyOf(m), data: JSON.stringify(m) })));
    expect(cachedPrs().map((m) => m.number).sort()).toEqual([1, 2]);
    expect(JSON.parse(db.getMinePr("acme/api#2")!).title).toBe("feat: thing");
    db.putMinePrs([{ key: keyOf(a), data: JSON.stringify(a) }]);
    expect(cachedPrs().map((m) => m.number)).toEqual([1]);
    expect(db.getMinePr("acme/api#2")).toBeNull();
  });

  test("a fresh list is not fetched again", async () => {
    const { ensureFresh } = await mineMod();
    db.putSetting("mine_fetched", String(Date.now()));
    db.putSetting("mine_error", "");
    ensureFresh();
    expect(db.getSetting("mine_refreshing")).toBeNull();
    expect(db.getSetting("mine_error")).toBe("");
  });

  test("worst PRs sort first", async () => {
    const { summarize, sortMine } = await mineMod();
    const ready = summarize(node({ number: 1 }, [], approvedBySpecter));
    const conflict = summarize(node({ number: 2, mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }, [], approvedBySpecter));
    const draft = summarize(node({ number: 3, isDraft: true }));
    expect(sortMine([draft, ready, conflict]).map((m) => m.number)).toEqual([2, 1, 3]);
  });
});

describe("monitors view", () => {
  const mod = () => import("../src/monitors");
  const mon = (over: Record<string, unknown> = {}) => ({ id: 1, name: "m", status: "Alert", priority: 3, tags: [], since: null, ...over });

  test("the config takes the host and the search from a monitor list link", async () => {
    const { parseConfig, searchQuery, monitorUrl } = await mod();
    const c = parseConfig(JSON.stringify({ url: "https://acme.datadoghq.com/monitors/manage?q=team%3Aplatform%20status%3Aalert&sort=status" }));
    expect(c.host).toBe("acme.datadoghq.com");
    expect(c.query).toBe("team:platform status:alert");
    expect(searchQuery(c)).toBe("(team:platform status:alert) AND muted:false");
    expect(monitorUrl(c, 42)).toBe("https://acme.datadoghq.com/monitors/42");
  });

  test("a config without a search or a host says what is missing", async () => {
    const { parseConfig } = await mod();
    expect(() => parseConfig("{")).toThrow("not valid JSON");
    expect(() => parseConfig(JSON.stringify({ url: "https://acme.datadoghq.com/monitors/manage" }))).toThrow("needs a search");
    expect(() => parseConfig(JSON.stringify({ query: "team:x" }))).toThrow("needs a url");
  });

  test("the API site comes from the link's host, not its organisation subdomain", async () => {
    const { siteOf } = await mod();
    expect(siteOf("acme.datadoghq.com")).toBe("datadoghq.com");
    expect(siteOf("app.datadoghq.eu")).toBe("datadoghq.eu");
    expect(siteOf("acme.us3.datadoghq.com")).toBe("us3.datadoghq.com");
    expect(siteOf("something.example.com")).toBe("datadoghq.com");
  });

  test("API keys come from the environment or the keychain, both are needed", async () => {
    const { parseConfig, credentials } = await mod();
    const c = parseConfig(JSON.stringify({ host: "acme.datadoghq.com", query: "x" }));
    const none = () => null;
    expect(credentials(c, {}, none)).toBeNull();
    expect(credentials(c, { DD_API_KEY: "a" }, none)).toBeNull();
    expect(credentials(c, { DD_API_KEY: "a", DD_APP_KEY: "b" }, none)).toEqual({ api: "a", app: "b", site: "datadoghq.com" });
    expect(credentials(c, { DD_SITE: "datadoghq.eu" }, (s) => (s.endsWith("api") ? "k1" : "k2"))).toEqual({ api: "k1", app: "k2", site: "datadoghq.eu" });
  });

  test("monitors from the API search keep priority, tags and when they triggered", async () => {
    const { fromApi } = await mod();
    const [m] = fromApi([{ id: 7, name: "disk full", status: "Alert", priority: 2, tags: ["team:a"], last_triggered_ts: 1_765_000_000 }, { name: "no id" }]);
    expect(m).toEqual({ id: 7, name: "disk full", status: "Alert", priority: 2, tags: ["team:a"], since: 1_765_000_000_000 });
    expect(fromApi([{ id: 8, name: "x", priority: null }])[0].priority).toBeNull();
  });

  test("Claude's answer is read from a bare or fenced array; an empty one means all clear", async () => {
    const { parseMonitors } = await mod();
    const json = JSON.stringify([{ id: 5, name: "a", status: "Warn", priority: 4, tags: ["team:x"], since: "2026-12-09T10:00:00Z" }]);
    expect(parseMonitors(json)?.[0]).toMatchObject({ id: 5, status: "Warn", priority: 4, since: Date.parse("2026-12-09T10:00:00Z") });
    expect(parseMonitors(`Here you go:\n\`\`\`json\n${json}\n\`\`\``)?.length).toBe(1);
    expect(parseMonitors("[]")).toEqual([]);
    expect(parseMonitors('{"error": "not logged in"}')).toBeNull();
    expect(parseMonitors("sorry, I could not")).toBeNull();
    expect(parseMonitors("[{broken")).toBeNull();
  });

  test("monitors sort by priority, then how bad the status is, then name", async () => {
    const { sortMonitors } = await mod();
    const sorted = sortMonitors([
      mon({ id: 1, name: "b", priority: 3 }),
      mon({ id: 2, name: "a", priority: null }),
      mon({ id: 3, name: "c", priority: 1, status: "Warn" }),
      mon({ id: 4, name: "d", priority: 1, status: "Alert" }),
      mon({ id: 5, name: "a", priority: 3 }),
    ] as any);
    expect(sorted.map((m) => m.id)).toEqual([4, 3, 5, 1, 2]);
  });

  test("a monitor's session is the one named for it, else one whose prompt links it", async () => {
    const { sessionFor } = await mod();
    const ref = (name: string, prompt: string | null = null) => ({ id: name, name, state: "waiting", prompt });
    expect(sessionFor(42, [ref("other"), ref("alert-42")])?.id).toBe("alert-42");
    expect(sessionFor(42, [ref("x", "Investigate https://acme.datadoghq.com/monitors/42?group=a")])?.id).toBe("x");
    expect(sessionFor(42, [ref("y", "see /monitors/421")])).toBeUndefined();
    expect(sessionFor(42, [ref("alert-421")])).toBeUndefined();
  });

  test("automatic refresh can be turned off, and then the watcher's check does not fetch", async () => {
    const { autoOn, setAuto, ensureFresh } = await mod();
    setAuto(false);
    expect(autoOn()).toBe(false);
    const before = db.getSetting("monitors_refreshing");
    await ensureFresh();
    expect(db.getSetting("monitors_refreshing")).toBe(before);
    setAuto(true);
    expect(autoOn()).toBe(true);
  });

  test("the stored monitors are replaced as a whole, so recovered ones drop out", async () => {
    const { cachedMonitors } = await mod();
    db.putMonitors([1, 2].map((id) => ({ key: String(id), data: JSON.stringify(mon({ id })) })));
    expect(cachedMonitors().map((m) => m.id).sort()).toEqual([1, 2]);
    db.putMonitors([{ key: "2", data: JSON.stringify(mon({ id: 2 })) }]);
    expect(cachedMonitors().map((m) => m.id)).toEqual([2]);
    expect(db.getMonitor("1")).toBeNull();
  });
});

describe("review board", () => {
  const mod = () => import("../src/reviews");
  const review = (over: Record<string, unknown> = {}) => ({ author: { login: "me" }, state: "APPROVED", submittedAt: "2026-12-08T10:00:00Z", body: "", commit: { oid: "aaa" }, comments: { totalCount: 0 }, ...over });
  const node = (over: Record<string, unknown> = {}, reviews: unknown[] = []) => ({
    number: 9, url: "https://github.com/acme/api/pull/9", title: "feat: x", isDraft: false, headRefName: "b", baseRefName: "main",
    updatedAt: "2026-12-08T12:00:00Z", repository: { nameWithOwner: "acme/api" }, author: { login: "alice" }, state: "OPEN",
    headRefOid: "aaa", additions: 10, deletions: 2, changedFiles: 3, body: "Adds x to y so z works fine.\n\nScore details (7/10)",
    reviews: { nodes: reviews }, latestReviews: { nodes: [] }, reviewThreads: { nodes: [] }, ...over,
  });
  const entry = async (over: Record<string, unknown>, reviews: unknown[] = [], note: unknown = null) => {
    const { summarizeReviewed } = await mod();
    const row = summarizeReviewed(node(over, reviews), "me");
    return { key: "acme/api#9", repo: "acme/api", number: 9, url: row.pr.url, title: row.pr.title, author: row.author, row, note } as any;
  };

  test("a PR is named by owner/repo#number or by its link", async () => {
    const { parseKey } = await mod();
    expect(parseKey("acme/api#9")).toEqual({ repo: "acme/api", number: 9 });
    expect(parseKey("see https://github.com/acme/api/pull/9/files")).toEqual({ repo: "acme/api", number: 9 });
    expect(parseKey("api#9")).toBeNull();
  });

  test("Specter's score and a PR's first line of prose are read from the description", async () => {
    const { parseScore, prLead } = await mod();
    expect(parseScore("x\nScore details (8/10)\ny")).toBe(8);
    expect(parseScore("Preliminary score: 7/10")).toBe(7);
    expect(parseScore("nothing")).toBeNull();
    expect(prLead("<!-- template\nhidden text that is long enough to count -->\n## Summary\n\nTears down the retired service and its monitors.\n")).toBe("Tears down the retired service and its monitors.");
    expect(prLead("## Only a heading")).toBeNull();
  });

  test("blockers come from the bullets under a Blockers heading", async () => {
    const { reviewBlockers } = await mod();
    expect(reviewBlockers("🤖️ Looks mostly fine.\n\n**Blockers:**\n- Missing auth check on `/admin`\n- Migration is not reversible\n\nNits below.")).toEqual(["Missing auth check on /admin", "Migration is not reversible"]);
    expect(reviewBlockers("### Blockers\n1. The query is unbounded\n\n### Notes\n- fine")).toEqual(["The query is unbounded"]);
    expect(reviewBlockers("Blockers: none")).toEqual([]);
    expect(reviewBlockers("🤖️ All good.")).toEqual([]);
  });

  test("your last decision counts, not a later comment, and only your reviews", async () => {
    const { summarizeReviewed } = await mod();
    const r = summarizeReviewed(
      node({}, [
        review({ state: "CHANGES_REQUESTED", submittedAt: "2026-12-01T10:00:00Z", commit: { oid: "old" } }),
        review({ state: "APPROVED", submittedAt: "2026-12-05T10:00:00Z" }),
        review({ state: "COMMENTED", submittedAt: "2026-12-06T10:00:00Z" }),
        review({ author: { login: "bob" }, state: "CHANGES_REQUESTED", submittedAt: "2026-12-07T10:00:00Z" }),
      ]),
      "ME",
    );
    expect(r.me).toMatchObject({ state: "APPROVED", commit: "aaa" });
    expect(r.specter).toBe(7);
    expect(r.author).toBe("alice");
    expect(summarizeReviewed(node({}, [review({ author: { login: "bob" } })]), "me").me).toBeNull();
  });

  test("resolution follows your verdict and whether the head moved since", async () => {
    const { resolution } = await mod();
    const cases: [Record<string, unknown>, unknown[], unknown, string][] = [
      [{}, [review({ state: "APPROVED" })], null, "approved"],
      [{}, [review({ state: "CHANGES_REQUESTED" })], null, "changes"],
      [{}, [review({ state: "COMMENTED" })], null, "commented"],
      [{ headRefOid: "bbb" }, [review({ state: "CHANGES_REQUESTED" })], null, "rereview"],
      [{ headRefOid: "bbb" }, [review({ state: "APPROVED" })], null, "rereview"],
      [{ state: "MERGED" }, [review({ state: "APPROVED" })], null, "done"],
      [{}, [], { state: "skipped", reason: "waiting on author", at: 1 }, "skipped"],
      [{}, [], { state: "proposed", verdict: "request-changes", at: Date.now() }, "confirm"],
      [{}, [review({ state: "APPROVED" })], { state: "proposed", verdict: "comment", at: Date.parse("2026-12-01T00:00:00Z") }, "approved"],
      [{}, [], { state: "posted", verdict: "approve", at: 1 }, "approved"],
    ];
    for (const [over, reviews, note, want] of cases) expect(resolution(await entry(over, reviews as any, note)).status as string).toBe(want);
    expect(resolution(await entry({ state: "MERGED" }, [review({ state: "APPROVED" })])).label).toBe("merged · approved");
    expect(resolution(await entry({ headRefOid: "bbb" }, [review({ state: "CHANGES_REQUESTED" })])).label).toBe("author pushed");
  });

  test("only a finished review that proposes approving without blockers is ready to approve in bulk", async () => {
    const { readyToApprove } = await mod();
    const proposal = (over: Record<string, unknown>) => ({ state: "proposed", verdict: "approve", auto: true, head: "aaa", at: Date.now(), ...over });
    expect(readyToApprove(await entry({}, [], proposal({})))).toBe(true);
    expect(readyToApprove(await entry({}, [], proposal({ nits: 2, inline: [{ path: "a", line: 1, kind: "nitpick", body: "n" }] })))).toBe(true);
    expect(readyToApprove(await entry({}, [], proposal({ verdict: "reapprove" })))).toBe(true);
    expect(readyToApprove(await entry({}, [], proposal({ verdict: "request-changes" })))).toBe(false);
    expect(readyToApprove(await entry({}, [], proposal({ verdict: "comment" })))).toBe(false);
    expect(readyToApprove(await entry({}, [], proposal({ blockers: ["unbounded query"] })))).toBe(false);
    expect(readyToApprove(await entry({}, [], proposal({ inline: [{ path: "a", line: 1, kind: "blocker", body: "b" }] })))).toBe(false);
    // The head moved since the review, you already approved, or it was dismissed: nothing waits for you.
    expect(readyToApprove(await entry({ headRefOid: "bbb" }, [], proposal({})))).toBe(false);
    expect(readyToApprove(await entry({}, [review({ state: "APPROVED", submittedAt: new Date(Date.now() + 60_000).toISOString() })], proposal({})))).toBe(false);
    expect(readyToApprove(await entry({}, [], proposal({ state: "skipped" })))).toBe(false);
  });

  test("a note updates what it is given and keeps the rest", async () => {
    const { mergeNote } = await mod();
    const first = mergeNote({}, { verdict: "request-changes", summary: " Does x. ", blocker: ["a", "b"], author: "@alice" }, 1);
    expect(first).toEqual({ state: "proposed", verdict: "request-changes", summary: "Does x.", blockers: ["a", "b"], author: "alice", at: 1 });
    expect(mergeNote(first, { state: "posted" }, 2)).toEqual({ ...first, state: "posted", at: 2 });
    expect(mergeNote(first, { blocker: ["c"] }, 3).blockers).toEqual(["c"]);
    expect(mergeNote({}, { state: "skipped", reason: "dup" }, 4)).toMatchObject({ state: "skipped", verdict: "skip", reason: "dup" });
  });

  test("the board lists reviewed PRs and PRs only a note knows, needing you first", async () => {
    const { entries, keyOf, summarizeReviewed } = await mod();
    const done = summarizeReviewed(node({ number: 1, state: "MERGED" }, [review({ state: "APPROVED" })]), "me");
    const stale = summarizeReviewed(node({ number: 2, headRefOid: "bbb" }, [review({ state: "APPROVED" })]), "me");
    db.putReviewedPrs([done, stale].map((r) => ({ key: keyOf(r.pr.repo, r.pr.number), data: JSON.stringify(r) })));
    db.putReviewNote("acme/api#3", JSON.stringify({ state: "proposed", verdict: "approve", title: "only noted", author: "carol", at: Date.now() }));
    const list = entries();
    expect(list.map((e) => e.number)).toEqual([3, 2, 1]);
    expect(list[0]).toMatchObject({ title: "only noted", author: "carol", row: null });
  });
});

describe("review board dismissal", () => {
  const mod = () => import("../src/reviews");
  const review = (state: string, oid = "aaa") => ({ author: { login: "me" }, state, submittedAt: "2026-12-08T10:00:00Z", body: "", commit: { oid }, comments: { totalCount: 0 } });
  const node = (over: Record<string, unknown>, reviews: unknown[]) => ({
    number: 9, url: "https://github.com/acme/api/pull/9", title: "t", isDraft: false, headRefName: "b", baseRefName: "main",
    updatedAt: "2026-12-08T12:00:00Z", repository: { nameWithOwner: "acme/api" }, author: { login: "alice" }, state: "OPEN",
    headRefOid: "aaa", additions: 1, deletions: 1, changedFiles: 1, body: "", reviews: { nodes: reviews }, latestReviews: { nodes: [] }, reviewThreads: { nodes: [] }, ...over,
  });
  const entry = async (over: Record<string, unknown>, reviews: unknown[], note: unknown = null) => {
    const { summarizeReviewed } = await mod();
    const row = summarizeReviewed(node(over, reviews), "me");
    return { key: "acme/api#9", repo: "acme/api", number: 9, url: row.pr.url, title: "t", author: "alice", row, note } as any;
  };

  test("approved and merged PRs are dismissed; what still needs you is not", async () => {
    const { isDismissed } = await mod();
    expect(isDismissed(await entry({}, [review("APPROVED")]))).toBe(true);
    expect(isDismissed(await entry({ state: "MERGED" }, [review("APPROVED")]))).toBe(true);
    expect(isDismissed(await entry({ headRefOid: "bbb" }, [review("APPROVED")]))).toBe(false);
    expect(isDismissed(await entry({}, [review("CHANGES_REQUESTED")]))).toBe(false);
    expect(isDismissed(await entry({}, [review("COMMENTED")]))).toBe(false);
    // Merged is finished whatever you decided; closed without merging stays unless you had approved it.
    expect(isDismissed(await entry({ state: "MERGED" }, [review("CHANGES_REQUESTED")]))).toBe(true);
    expect(isDismissed(await entry({ state: "MERGED" }, [review("COMMENTED")]))).toBe(true);
    expect(isDismissed(await entry({ state: "MERGED" }, []))).toBe(true);
    expect(isDismissed(await entry({ state: "CLOSED" }, [review("APPROVED")]))).toBe(true);
    expect(isDismissed(await entry({ state: "CLOSED" }, [review("CHANGES_REQUESTED")]))).toBe(false);
    expect(isDismissed(await entry({}, [], { state: "proposed", verdict: "approve", at: Date.now() }))).toBe(false);
    expect(isDismissed(await entry({}, [], { state: "posted", verdict: "approve", at: 1 }))).toBe(true);
  });

  test("the rows on screen for a query are the ones fzf matches", async () => {
    const { shownFor, keyOf } = await mod();
    db.putReviewNote("acme/api#11", JSON.stringify({ state: "proposed", verdict: "approve", title: "feat: alpha thing", author: "carol", at: Date.now() }));
    db.putReviewNote("acme/api#12", JSON.stringify({ state: "proposed", verdict: "approve", title: "fix: beta thing", author: "dave", at: Date.now() }));
    const keys = (q: string) => shownFor(q).map((e) => keyOf(e.repo, e.number)).filter((k) => k === "acme/api#11" || k === "acme/api#12");
    expect(keys("").sort()).toEqual(["acme/api#11", "acme/api#12"]);
    if (Bun.which("fzf")) {
      expect(keys("alpha")).toEqual(["acme/api#11"]);
      expect(keys("'beta dave")).toEqual(["acme/api#12"]);
      expect(keys("nomatchatall")).toEqual([]);
    }
  });

  test("the board hides dismissed PRs unless asked for them", async () => {
    const { visible, summarizeReviewed, keyOf } = await mod();
    const rows = [
      summarizeReviewed(node({ number: 21 }, [review("APPROVED")]), "me"),
      summarizeReviewed(node({ number: 22, state: "MERGED" }, [review("APPROVED")]), "me"),
      summarizeReviewed(node({ number: 23 }, [review("CHANGES_REQUESTED")]), "me"),
    ];
    db.putReviewedPrs(rows.map((r) => ({ key: keyOf(r.pr.repo, r.pr.number), data: JSON.stringify(r) })));
    // Only this test's PRs: an earlier test leaves a note for #3 in the same database.
    const mine = (all: boolean) => visible(all).map((e) => e.number).filter((n) => n >= 20).sort();
    expect(mine(false)).toEqual([23]);
    expect(mine(true)).toEqual([21, 22, 23]);
  });
});

describe("review queue discovery", () => {
  const q = () => import("../src/queue");
  const SEARCH = "is:open is:pr -team-review-requested:acme/skip (team-review-requested:acme/a OR team-review-requested:acme/b OR review-requested:@me) -author:bot -author:@me";

  test("a search with an OR group becomes one query per alternative, without parentheses, with @me replaced", async () => {
    const { expandQuery } = await q();
    const out = expandQuery(SEARCH, "miguel");
    expect(out).toEqual([
      "is:open is:pr -team-review-requested:acme/skip team-review-requested:acme/a -author:bot -author:miguel",
      "is:open is:pr -team-review-requested:acme/skip team-review-requested:acme/b -author:bot -author:miguel",
      "is:open is:pr -team-review-requested:acme/skip review-requested:miguel -author:bot -author:miguel",
    ]);
    expect(expandQuery("is:pr author:@me", "m")).toEqual(["is:pr author:m"]);
    expect(expandQuery("(a OR b) (c OR d)", "m")).toEqual(["a c", "a d", "b c", "b d"]);
  });

  test("the teams that put a PR in the queue are the positive team requests of the search", async () => {
    const { teamsOf, parseConfig } = await q();
    expect(teamsOf(SEARCH)).toEqual(["acme/a", "acme/b"]);
    const c = parseConfig(JSON.stringify({ url: `https://github.com/pulls/search?q=${encodeURIComponent(SEARCH)}`, ignoreAuthors: ["Renovate[bot]"] }));
    expect(c.query).toBe(SEARCH);
    expect(c.teams).toEqual(["acme/a", "acme/b"]);
    expect(c.ignoreAuthors).toEqual(["renovate[bot]"]);
    expect(() => parseConfig("{}")).toThrow("needs a url");
    expect(() => parseConfig("[")).toThrow("not valid JSON");
  });

  const cfg = async (over: Record<string, unknown> = {}) => (await q()).parseConfig(JSON.stringify({ query: SEARCH, ...over }));
  const cand = (over: Record<string, unknown> = {}) => ({
    key: "acme/api#1", repo: "acme/api", number: 1, url: "u", title: "t", author: "alice", authorIsBot: false, headOid: "h1", updatedAt: "2026-12-01T00:00:00Z",
    requestedTeams: ["acme/a"], reviews: [], openThreads: [], ...over,
  }) as any;
  const review = (login: string, state: string, commit: string | null = "h1") => ({ login, isBot: false, state, commit, at: 1 });

  test("a PR nobody has dealt with needs you", async () => {
    const { judge } = await q();
    expect(judge(cand(), await cfg(), "me")).toEqual({ needs: true });
  });

  test("automation authors are skipped, by part of the login", async () => {
    const { judge } = await q();
    expect(judge(cand({ author: "acme-renovate[bot]" }), await cfg(), "me")).toEqual({ needs: false, reason: "automation" });
    expect(judge(cand({ author: "someone" }), await cfg({ ignoreAuthors: ["release-ops"] }), "me")).toEqual({ needs: true });
    expect(judge(cand({ author: "acme-release-ops" }), await cfg({ ignoreAuthors: ["release-ops"] }), "me")).toMatchObject({ needs: false });
  });

  test("a PR already decided on its current head is skipped; one decided on an older head is not", async () => {
    const { judge } = await q();
    const c = await cfg();
    expect(judge(cand({ reviews: [review("me", "APPROVED")] }), c, "me")).toMatchObject({ needs: false, reason: expect.stringContaining("you approved") });
    expect(judge(cand({ reviews: [review("me", "APPROVED", "old")] }), c, "me")).toEqual({ needs: true });
    // The author's own review does not count, and a teammate's counts only on the current head.
    expect(judge(cand({ reviews: [review("alice", "APPROVED")] }), c, "me")).toEqual({ needs: true });
    expect(judge(cand({ requestedTeams: [], reviews: [review("bob", "CHANGES_REQUESTED")] }), c, "me")).toMatchObject({ needs: false, reason: "@bob already requested changes" });
  });

  test("while a team is still asked, only a member's verdict clears the PR", async () => {
    const { judge } = await q();
    const c = await cfg();
    const members = (t: string) => (t === "acme/a" ? ["bob"] : []);
    expect(judge(cand({ reviews: [review("carol", "APPROVED")] }), c, "me", members)).toEqual({ needs: true });
    expect(judge(cand({ reviews: [review("bob", "APPROVED")] }), c, "me", members)).toMatchObject({ needs: false, reason: "@bob already approved" });
  });

  test("your own comment without news from the author means waiting on the author", async () => {
    const { judge } = await q();
    const c = await cfg();
    expect(judge(cand({ reviews: [review("me", "COMMENTED")] }), c, "me")).toEqual({ needs: false, reason: "waiting on the author" });
    expect(judge(cand({ reviews: [review("me", "COMMENTED", "old")] }), c, "me")).toEqual({ needs: true });
  });

  test("open bot findings at a serious severity hold a PR back, minor ones do not", async () => {
    const { judge, botFindings } = await q();
    const c = await cfg({ findingBots: { specterv2: ["Critical", "High", "Medium"], coderabbitai: ["Critical", "Major"] } });
    const thread = (login: string, body: string) => ({ login, body });
    const medium = cand({ openThreads: [thread("specterv2", "**Medium** token is logged"), thread("specterv2", "**Low** naming")] });
    expect(botFindings(medium, c.findingBots)).toBe(1);
    expect(judge(medium, c, "me")).toEqual({ needs: false, reason: "1 open bot finding" });
    expect(judge(cand({ openThreads: [thread("coderabbitai", "_⚠️ Potential issue_ | _🟠 Major_ off by one")] }), c, "me")).toMatchObject({ needs: false });
    expect(judge(cand({ openThreads: [thread("coderabbitai", "🟡 Minor typo"), thread("someone", "Critical thing")] }), c, "me")).toEqual({ needs: true });
  });

  test("a search result becomes a candidate: latest decisive review per person, unresolved threads only", async () => {
    const { toCandidate } = await q();
    const c = toCandidate({
      id: "x", number: 5, url: "u", title: "t", state: "OPEN", headRefOid: "h", updatedAt: "2026-12-01T00:00:00Z",
      repository: { nameWithOwner: "acme/api" }, author: { login: "alice", __typename: "User" },
      reviewRequests: { nodes: [{ requestedReviewer: { __typename: "Team", slug: "a", organization: { login: "acme" } } }, { requestedReviewer: { __typename: "User" } }] },
      reviews: { nodes: [
        { author: { login: "bob", __typename: "User" }, state: "APPROVED", submittedAt: "2026-12-01T10:00:00Z", commit: { oid: "h" } },
        { author: { login: "bob", __typename: "User" }, state: "COMMENTED", submittedAt: "2026-12-01T11:00:00Z", commit: { oid: "h" } },
      ] },
      reviewThreads: { nodes: [{ isResolved: false, comments: { nodes: [{ author: { login: "specterv2" }, body: "**High** x" }] } }, { isResolved: true, comments: { nodes: [] } }] },
    });
    expect(c.key).toBe("acme/api#5");
    expect(c.requestedTeams).toEqual(["acme/a"]);
    expect(c.reviews).toHaveLength(1);
    expect(c.reviews[0]).toMatchObject({ login: "bob", state: "APPROVED" });
    expect(c.openThreads).toEqual([{ login: "specterv2", body: "**High** x" }]);
  });
});

describe("unattended reviews", () => {
  const r = () => import("../src/reviewer");
  const item = { key: "acme/api#1", repo: "acme/api", number: 1, url: "u", title: "t", author: "alice", headOid: "h1", updatedAt: "2026-12-01T00:00:00Z" };
  const block = (o: unknown) => `I looked.\n<carriot-review>\n${JSON.stringify(o)}\n</carriot-review>`;

  test("the result block is read, validated and cleaned", async () => {
    const { parseResult } = await r();
    const ok = parseResult(block({ verdict: "approve-nits", summary: " Adds x. ", blockers: [], inline: [{ path: "./a.ts", line: 3, kind: "nitpick", body: " rename " }, { path: "b.ts", line: 0, kind: "nitpick", body: "bad line" }, { path: "c.ts", line: 4, body: "" }], head: "h1" }));
    expect(ok).toMatchObject({ verdict: "approve-nits", summary: "Adds x.", head: "h1" });
    expect(ok?.inline).toEqual([{ path: "a.ts", line: 3, kind: "nitpick", body: "rename" }]);
    expect(parseResult("```json\n" + block({ verdict: "approve", summary: "ok" }) + "\n```")?.verdict).toBe("approve");
    expect(parseResult(block({ verdict: "approve", summary: "first" }) + block({ verdict: "request-changes", summary: "last", blockers: ["b"] }))?.verdict).toBe("request-changes");
  });

  test("a result that cannot be acted on is rejected", async () => {
    const { parseResult } = await r();
    expect(parseResult("no block at all")).toBeNull();
    expect(parseResult("<carriot-review>{not json</carriot-review>")).toBeNull();
    expect(parseResult(block({ verdict: "maybe", summary: "x" }))).toBeNull();
    expect(parseResult(block({ verdict: "approve" }))).toBeNull();
    expect(parseResult(block({ verdict: "request-changes", summary: "x", blockers: [], inline: [{ path: "a", line: 1, kind: "nitpick", body: "n" }] }))).toBeNull();
    expect(parseResult(block({ verdict: "request-changes", summary: "x", blockers: ["real problem"] }))?.blockers).toEqual(["real problem"]);
  });

  test("a result becomes a proposal with its nitpicks counted", async () => {
    const { toNote, parseResult } = await r();
    const nits = parseResult(block({ verdict: "approve-nits", summary: "s", inline: [{ path: "a", line: 1, kind: "nitpick", body: "n" }, { path: "a", line: 2, kind: "nitpick", body: "m" }] }))!;
    expect(toNote(item, nits, "h1", 5)).toMatchObject({ state: "proposed", verdict: "approve", nits: 2, head: "h1", auto: true, at: 5, title: "t", author: "alice" });
    const changes = parseResult(block({ verdict: "request-changes", summary: "s", blockers: ["b"] }))!;
    expect(toNote(item, changes, "h1")).toMatchObject({ verdict: "request-changes", nits: 0, blockers: ["b"] });
    expect(toNote(item, parseResult(block({ verdict: "approve", summary: "s" }))!, "h1").nits).toBe(0);
  });

  test("a PR is reviewed again only when nothing current is recorded for its head", async () => {
    const { wantsReview } = await r();
    const note = (o: Record<string, unknown>) => ({ state: "proposed", at: 1, ...o }) as any;
    const job = (o: Record<string, unknown>) => ({ head: "h1", state: "failed", started: 1, attempts: 1, ...o }) as any;
    expect(wantsReview(item, null, undefined)).toBe(true);
    expect(wantsReview(item, note({ head: "h1" }), undefined)).toBe(false);
    expect(wantsReview(item, note({}), undefined)).toBe(false);
    expect(wantsReview(item, note({ head: "old" }), undefined)).toBe(true);
    expect(wantsReview(item, null, job({ state: "running" }))).toBe(false);
    expect(wantsReview(item, null, job({ state: "failed", attempts: 1 }))).toBe(true);
    expect(wantsReview(item, null, job({ state: "failed", attempts: 2 }))).toBe(false);
    expect(wantsReview(item, null, job({ state: "failed", attempts: 2, head: "old" }))).toBe(true);
  });

  test("auto-review starts the PRs that waited longest, up to the limit, and only when it is on", async () => {
    const { tick, setAuto, CONCURRENCY } = await r();
    const items = [3, 1, 2, 4].map((n) => ({ ...item, key: `acme/api#${n}`, number: n, updatedAt: `2026-12-0${n}T00:00:00Z` }));
    const started: string[] = [];
    setAuto(false);
    expect(tick(items, () => null, (i) => started.push(i.key))).toEqual([]);
    setAuto(true);
    const out = tick(items, () => null, (i) => started.push(i.key));
    expect(out).toEqual(["acme/api#1", "acme/api#2", "acme/api#3", "acme/api#4"].slice(0, CONCURRENCY));
    setAuto(false);
  });

  test("a job whose process is gone counts as failed", async () => {
    const { jobs } = await r();
    db.putReviewJob("acme/api#77", JSON.stringify({ head: "h", state: "running", pid: 2_147_000_000, started: 1, attempts: 1 }));
    expect(jobs().get("acme/api#77")).toMatchObject({ state: "failed", error: expect.stringContaining("stopped") });
  });
});

describe("posting a review", () => {
  const p = () => import("../src/review-post");
  const patch = "@@ -1,3 +10,4 @@ fn\n ctx a\n-removed\n+added b\n+added c\n ctx d\n\\ No newline at end of file\n@@ -40,2 +60,2 @@\n ctx\n+new";

  test("a comment can go on added and context lines of a hunk, not on removed lines or outside", async () => {
    const { rightLines } = await p();
    expect([...rightLines(patch)].sort((a, b) => a - b)).toEqual([10, 11, 12, 13, 60, 61]);
    expect(rightLines(null).size).toBe(0);
  });

  const note = (o: Record<string, unknown> = {}) => ({
    state: "proposed", at: 1, summary: "Adds x.", head: "h1", blockers: ["Missing auth check"],
    inline: [
      { path: "a.ts", line: 11, kind: "nitpick", body: "rename this" },
      { path: "a.ts", line: 99, kind: "nitpick", body: "off the diff" },
      { path: "b.ts", line: 5, kind: "blocker", body: "no auth here" },
    ], ...o,
  }) as any;
  const anchors = () => new Map([["a.ts", new Set([10, 11, 12])], ["b.ts", new Set([5])]]);

  test("approving silently posts no text and no comments, and says what it leaves out", async () => {
    const { buildPayload } = await p();
    const out = buildPayload("approve-silent", note(), anchors());
    expect(out).toMatchObject({ event: "APPROVE", body: "", comments: [], folded: 0 });
    expect(out.leftOut).toEqual(["Missing auth check", "b.ts:5 no auth here"]);
  });

  test("approving with nitpicks posts the nitpicks, folds the ones off the diff into the text, and leaves the blockers out", async () => {
    const { buildPayload, ROBOT } = await p();
    const out = buildPayload("approve-nits", note(), anchors());
    expect(out.event).toBe("APPROVE");
    expect(out.comments).toEqual([{ path: "a.ts", line: 11, side: "RIGHT", body: `${ROBOT} nitpick: rename this` }]);
    expect(out.body).toBe(`${ROBOT} Adds x.\n\n- \`a.ts:99\` nitpick: off the diff`);
    expect(out.folded).toBe(1);
    expect(out.leftOut).toContain("Missing auth check");
  });

  test("requesting changes posts everything, blockers plain and nitpicks prefixed, in one review", async () => {
    const { buildPayload, ROBOT } = await p();
    const out = buildPayload("request-changes", note(), anchors());
    expect(out.event).toBe("REQUEST_CHANGES");
    expect(out.comments.map((c) => c.body)).toEqual([`${ROBOT} nitpick: rename this`, `${ROBOT} no auth here`]);
    expect(out.body).toContain("**Blockers:**\n- Missing auth check");
    expect(out.body).toContain("`a.ts:99` nitpick: off the diff");
    expect(out.leftOut).toEqual([]);
  });

  test("a review text is never prefixed twice, and a missing summary falls back to a plain sentence", async () => {
    const { buildPayload, ROBOT } = await p();
    expect(buildPayload("approve-nits", note({ summary: undefined, body: `${ROBOT} Already prefixed.` }), anchors()).body.startsWith(`${ROBOT} Already prefixed.`)).toBe(true);
    expect(buildPayload("approve-nits", note({ summary: undefined, body: undefined, inline: [] }), anchors()).body).toBe(`${ROBOT} Approved, with a few non-blocking notes.`);
    expect(buildPayload("request-changes", note({ summary: undefined, body: undefined, blockers: [], inline: [] }), anchors()).body).toBe(`${ROBOT} Changes requested.`);
  });

  test("the choices are labelled with what they carry, and described in full for the confirmation", async () => {
    const { buildPayload, label, describe } = await p();
    const n = note();
    expect(label("approve-silent", buildPayload("approve-silent", n, anchors()))).toBe("Approve silently");
    expect(label("approve-nits", buildPayload("approve-nits", n, anchors()))).toBe("Approve with 2 nitpicks");
    expect(label("request-changes", buildPayload("request-changes", n, anchors()))).toBe("Request changes (3 comments)");
    const text = describe("approve-nits", buildPayload("approve-nits", n, anchors()), "api#1");
    expect(text).toContain("APPROVE api#1");
    expect(text).toContain("a.ts:11");
    expect(text).toContain("Not posted by this choice (2)");
    expect(describe("approve-silent", buildPayload("approve-silent", n, anchors()), "api#1")).toContain("no text at all");
  });

  test("dismissing a proposal records it as skipped and posting records it as posted", async () => {
    const { dismiss, recordPosted } = await p();
    db.putReviewNote("acme/api#31", JSON.stringify(note()));
    dismiss("acme/api#31");
    expect(JSON.parse(db.getReviewNote("acme/api#31")!)).toMatchObject({ state: "skipped", verdict: "skip", summary: "Adds x." });
    recordPosted("acme/api#31", "request-changes");
    expect(JSON.parse(db.getReviewNote("acme/api#31")!)).toMatchObject({ state: "posted", verdict: "request-changes" });
  });
});

describe("review board states for the queue", () => {
  const mod = () => import("../src/reviews");
  const item = { key: "acme/api#8", repo: "acme/api", number: 8, url: "u", title: "t", author: "alice", headOid: "h1", updatedAt: "2026-12-01T00:00:00Z" };
  const e = (o: Record<string, unknown>) => ({ key: item.key, repo: "acme/api", number: 8, url: "u", title: "t", author: "alice", row: null, note: null, item, job: null, ...o }) as any;
  const status = async (x: unknown) => (await mod()).resolution(x as any).status as string;

  test("a PR from the queue is queued, being reviewed, failed or ready", async () => {
    expect(await status(e({}))).toBe("queued");
    expect(await status(e({ job: { state: "running", started: Date.now(), head: "h1", attempts: 1 } }))).toBe("reviewing");
    expect(await status(e({ job: { state: "failed", started: 1, head: "h1", attempts: 1, error: "boom" } }))).toBe("failed");
    const ready = e({ note: { state: "proposed", verdict: "approve", nits: 2, auto: true, head: "h1", at: 5 } });
    expect(await status(ready)).toBe("confirm");
    expect((await mod()).resolution(ready).label).toBe("ready: approve + 2 nits");
  });

  test("a proposal for an older head is queued again, and a newer running review replaces a proposal", async () => {
    const { resolution } = await mod();
    const old = e({ note: { state: "proposed", verdict: "approve", auto: true, head: "old", at: 5 } });
    expect(resolution(old).status).toBe("queued");
    expect(resolution(old).label).toContain("head moved");
    const again = e({ note: { state: "proposed", verdict: "approve", auto: true, head: "h1", at: 5 }, job: { state: "running", started: 10, head: "h1", attempts: 2 } });
    expect(resolution(again).status).toBe("reviewing");
  });

  test("ready proposals come before everything else on the board", async () => {
    const { resolution } = await mod();
    expect(resolution(e({ note: { state: "proposed", verdict: "request-changes", auto: true, head: "h1", at: 5 } })).label).toBe("ready: request changes");
    expect(resolution(e({ note: { state: "proposed", verdict: "approve", auto: false, head: "h1", at: 5 } })).label).toBe("confirm: approve");
    expect(resolution(e({ note: { state: "skipped", reason: "dismissed", head: "h1", at: 5 } })).status).toBe("skipped");
  });
});

describe("the read-only gh for unattended reviews", () => {
  const guard = join(import.meta.dir, "../review/gh");
  const fake = join(dir, "realgh");
  writeFileSync(fake, '#!/bin/sh\necho "REAL: $*"\n', { mode: 0o755 });
  const run = (...args: string[]) => {
    const p = Bun.spawnSync([guard, ...args], { env: { ...process.env, CARRIOT_REAL_GH: fake }, stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString().trim() };
  };

  test("reads go through to the real gh", () => {
    for (const args of [["pr", "view", "1", "--json", "title"], ["pr", "diff", "1"], ["api", "repos/o/r/pulls/1/files", "--paginate"], ["api", "-X", "GET", "search/issues", "-f", "q=x"], ["api", "graphql", "-f", "query=query { viewer { login } }"], ["search", "prs", "x"], ["auth", "status"]])
      expect(run(...args)).toMatchObject({ code: 0, out: `REAL: ${args.join(" ")}` });
  });

  test("anything that would write is refused and never reaches the real gh", () => {
    const writes = [
      ["pr", "review", "1", "--approve"], ["pr", "comment", "1", "-b", "x"], ["pr", "merge", "1"], ["pr", "close", "1"], ["pr", "edit", "1"], ["issue", "comment", "1"],
      ["api", "-X", "POST", "repos/o/r/pulls/1/reviews"], ["api", "repos/o/r/pulls/1/reviews", "-f", "body=x"], ["api", "repos/o/r/pulls/1/reviews", "--input", "-"],
      ["api", "-XPOST", "repos/o/r"], ["api", "--method=PATCH", "repos/o/r"], ["api", "--method", "delete", "repos/o/r/x"], ["api", "-X", "put", "repos/o/r"],
      ["api", "graphql", "-f", "query=mutation { x }"], ["api", "graphql", "-f", "query=MUTATION { x }"], ["api", "graphql", "-F", "query=@/tmp/q.graphql"], ["api", "graphql", "--input", "-"],
      ["repo", "delete", "o/r"], ["secret", "set", "X"], ["workflow", "run", "x"], ["extension", "install", "x"],
    ];
    for (const args of writes) {
      const r = run(...args);
      expect(r.code).toBe(126);
      expect(r.out).toBe("");
    }
  });

  test("it refuses to run without knowing the real gh", () => {
    const p = Bun.spawnSync([guard, "pr", "view", "1"], { env: { ...process.env, CARRIOT_REAL_GH: "" }, stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).not.toBe(0);
  });
});

describe("shortcuts", () => {
  const root = join(import.meta.dir, "..");
  const read = (f: string) => readFileSync(join(root, f), "utf8");
  const mod = () => import("../src/shortcuts");

  /** carriot.wezterm.lua: "cmd+shift+b" → the tmux prefix key it sends ("B"). */
  const wezterm = () => {
    const out = new Map<string, string>();
    const re = /\{ mods = "([A-Z|]+)", key = "([^"]+)", action = keys\.tmux_prefixed_key\(\{ (mods = "SHIFT", )?key = "([^"]+)" \}\) \}/g;
    for (const m of read("carriot.wezterm.lua").matchAll(re)) out.set(`${m[1].toLowerCase().replace("|", "+")}+${m[2]}`, m[3] ? m[4].toUpperCase() : m[4]);
    return out;
  };

  test("every tmux key in the list is bound in carriot.tmux", async () => {
    const { ALL } = await mod();
    const tmux = read("carriot.tmux");
    for (const s of ALL) if (s.tmux) expect(new RegExp(`^bind ${s.tmux} `, "m").test(tmux), `${s.name}: prefix ${s.tmux}`).toBe(true);
  });

  test("every WezTerm shortcut in the list is bound, and sends the tmux key listed for it", async () => {
    const { ALL } = await mod();
    const bound = wezterm();
    for (const s of ALL) if (s.wezterm) expect(bound.get(s.wezterm), `${s.name}: ${s.wezterm}`).toBe(s.tmux);
  });

  test("every reins key in the list is handled by reins", async () => {
    const { ALL } = await mod();
    const reins = read("src/reins.ts");
    for (const s of ALL) if (s.reins) expect(reins.includes(`case "${s.reins}"`), `${s.name}: ${s.reins} in reins`).toBe(true);
  });

  test("the work surfaces and help have a key in tmux, WezTerm and reins", async () => {
    const { GROUPS } = await mod();
    for (const g of GROUPS.filter((g) => g.title !== "Sessions"))
      for (const s of g.items) expect([s.name, !!s.tmux, !!s.wezterm, !!s.reins]).toEqual([s.name, true, true, true]);
  });

  test("there is no review queue session any more: the board is the one place for reviews", async () => {
    const { ALL } = await mod();
    expect(read("carriot.tmux")).not.toContain("standing review-queue");
    expect(read("src/reins.ts")).not.toContain("standing");
    expect(read("src/reviews.ts")).not.toContain("standing review-queue");
    expect(ALL.some((s) => /queue/i.test(s.name))).toBe(false);
    expect(wezterm().get("cmd+shift+r")).toBeUndefined();
    // B opens the review board popup in reins.
    const reins = read("src/reins.ts");
    const board = reins.slice(reins.indexOf('case "B":'), reins.indexOf('case "M":'));
    expect(board).toContain("tmux.popup");
    expect(board).toContain("} reviews`");
  });

  test("no key is used for two things on the same surface", async () => {
    const { ALL } = await mod();
    for (const surface of ["tmux", "wezterm", "reins"] as const) {
      const keys = ALL.map((s) => s[surface]).filter(Boolean);
      expect(keys.length, surface).toBe(new Set(keys).size);
    }
  });

  test("reins' footer shows help and the work surface keys", async () => {
    const { GROUPS } = await mod();
    const reins = read("src/reins.ts");
    const footer = reins.slice(reins.indexOf("const keys = ["), reins.indexOf("return fit(` ${keys.map"));
    // The first element of each pair is a label such as "j/k ^n/^p": its parts are the keys it shows.
    const shown = new Set([...footer.matchAll(/\["([^"]+)", "/g)].flatMap((m) => m[1].split(/[\/ ]+/)));
    for (const g of GROUPS.filter((g) => g.title !== "Sessions"))
      for (const s of g.items) if (s.reins) expect(shown.has(s.reins), `${s.name} (${s.reins}) in the footer`).toBe(true);
  });

  test("the README table is the generated one", async () => {
    const { markdown } = await mod();
    const readme = read("README.md");
    const block = readme.slice(readme.indexOf("<!-- shortcuts:start -->") + "<!-- shortcuts:start -->".length, readme.indexOf("<!-- shortcuts:end -->")).trim();
    expect(block).toBe(markdown());
  });

  test("the cheatsheet lists every shortcut with its keys", async () => {
    const { ALL } = await mod();
    const p = Bun.spawnSync([process.execPath, join(root, "src/cli.ts"), "help"], { env: { ...process.env, CARRIOT_DB: join(dir, "help.db") }, stdout: "pipe", stderr: "pipe" });
    const text = p.stdout.toString().replace(/\x1b\[[0-9;]*m/g, "");
    for (const s of ALL) {
      expect(text, s.name).toContain(s.name);
      if (s.tmux) expect(text, `${s.name} tmux`).toContain(`prefix ${s.tmux}`);
      if (s.wezterm) expect(text, `${s.name} wezterm`).toContain(s.wezterm);
    }
  });
});
