# carriot

Status of every agent session at a glance: who is working, planning, or waiting on you. Jump to it in one keystroke, and read its plan or PR before approving.

Open `docs/carriot-overview.html` in a browser for the full walkthrough (workflow, terminal UI, web dashboard, architecture).

## Shortcuts

Every shortcut, in tmux (prefix `C-a`), WezTerm (no prefix) and inside reins. `carriot help` prints this with every popup's keys, and so do `prefix G`, `cmd+/` and `h` in reins; the popups also list their own keys at the top. This table is generated from `src/shortcuts.ts` (`bun src/shortcuts.ts`), and a test checks each key against `carriot.tmux`, `carriot.wezterm.lua` and reins, so it cannot drift from the code.

<!-- shortcuts:start -->
|  | tmux | WezTerm | reins | does |
| --- | --- | --- | --- | --- |
| **Sessions** |  |  |  |  |
| Reins | `prefix T` | `cmd+shift+a` | — | every session, full screen (again: go back) |
| Picker | `prefix F` | `cmd+g` | `/` | fuzzy session picker popup (in reins: find) |
| Next waiting | `prefix b` | `cmd+b` | `n` | jump to the session waiting on you the longest |
| New agent | `prefix A` | `cmd+shift+t` | `a` | new agent window, optional first prompt |
| Park | `prefix P` | `cmd+shift+p` | `p` | park the session out of sight, it keeps running |
| Close | `prefix X` | `cmd+shift+w` | `x` | end the session and close its pane |
| Resume lost | `prefix R` | — | `R` | reopen sessions lost in the last day |
| Web dashboard | `prefix O` | `cmd+shift+o` | `o` | the dashboard, on the current session |
| **Work surfaces** |  |  |  |  |
| Review board | `prefix B` | `cmd+shift+b` | `B` | new PRs to review, the reviews carriot ran, act on them |
| My open PRs | `prefix M` | `cmd+shift+g` | `P` | your open PRs and what blocks each from merging |
| Monitors | `prefix W` | `cmd+shift+m` | `M` | triggering, unmuted monitors; investigate one |
| Scout | `prefix S` | `cmd+shift+s` | `S` | the scout popup (in reins ? asks it about a session) |
| **Help** |  |  |  |  |
| Cheatsheet | `prefix G` | `cmd+/` | `h` | this list and every key |
<!-- shortcuts:end -->

## How it works

Agent hooks call `bin/carriot hook <agent>`. An adapter (`src/adapters/<agent>.ts`) normalizes the payload into a `AgentEvent`, which is written to SQLite (`~/.local/state/carriot/carriot.db`, override with `CARRIOT_DB`). Every surface reads that database:

- **tmux**: each window gets a `@carriot_badge` option holding the worst state among its agents.
- **`carriot reins`**: full-screen view of every session, in its own tmux session (`carriot-reins`, apart from the sessions agents live in; `prefix T` / cmd+shift+a toggles in, with the session you pressed it from already selected, and back out; it keeps running in between): live session list, plan / PR preview / terminal tabs, jump and reply.
  - **Scout**: a cheap model (`CARRIOT_SCOUT_MODEL`, default `deepseek/deepseek-v4.1-flash`) that reads the other sessions for you, read-only.
    - Every session that waits on you gets a one-line *needs from you* ("Approve splitting the ticket…") in its row and overview, written when it enters that state.
    - `b` in reins briefs you in the report panel (nothing opens it on its own): what is waiting on you, what changed since you last had reins open (so after a night, a weekend or time off it covers everything since), and what is still open even if nothing touched it meanwhile. `b` again hides the panel, esc closes it.
    - `?` sends a question to the scout about the selected session and shows it in a popup: a running scout gets the question submitted, otherwise it starts with the question as its first prompt. Tab in the question box asks about all sessions instead.
    - `w` writes up the last 24 hours for your team (TL;DR, then done / in progress / blocked, no ticket IDs) and copies it to the clipboard; `carriot writeup [--hours N]` prints it.
    - `prefix S` / cmd+shift+s shows the scout in a popup from anywhere, starting it if it is not running. Pressed again inside the popup (or `prefix d`), it hides the popup; the scout keeps running in its own tmux session (`carriot-scout`), so the next `prefix S` brings back the same conversation. `carriot scout` does the same.
    - `S` in reins shows the scout popup for follow-up questions, pre-filling the selected session. `c` in reins ends the scout and its conversation, as do `prefix X` and `/exit` inside it; quitting reins leaves it running. The first start asks you to trust its folder once.

    It runs in `scout/` next to the database, outside the hub, so the carriot hooks never track it and your MCP servers stay out (`--strict-mcp-config`). Its tools are limited to `carriot ls/screen/plan/pr`, read-only `sqlite3` on the database, `git log/diff/status/show` in the worktrees, and the sessions' transcripts in `~/.claude/projects`; summaries (needs, briefings, write-ups) get no tools at all, only the data reins hands them. One-off runs are not saved as transcripts.
- **`carriot pick`**: fzf popup with preview; jump, plan, PR preview, pane capture.
- **`carriot next`**: jump to the session that has waited on you the longest.
- **`carriot serve`**: local web dashboard with live updates, rendered plans, GitHub-style PR preview, and replies. The PR preview has a file tree, syntax highlighting, expandable context, and line comments sent back to the agent as one review ("Request changes" declines a pending `gh pr create`).

Agents without an adapter can push states directly: `carriot emit --agent pi --session <id> --state waiting --detail "…"`.

## Dashboard app

`carriot app install` builds **Carriot.app** into `~/Applications`: the dashboard in its own window, with a Dock and ⌘-Tab entry and the carriot icon. It is a small Swift program (`app/Carriot.swift`, compiled with the Xcode Swift compiler, no dependencies) around a web view. It starts the dashboard server when needed, retries while the server restarts, opens PR and ticket links in your browser, and keeps running when its window is closed (click the Dock icon to bring it back). Rerun `carriot app install` after changes to the Swift file.

`carriot open` (⌘⇧O, `prefix O`, `o` in reins) opens the dashboard on the session in the pane you are in. With the app installed it sends `carriot://focus/<session>`, which brings the one Carriot window forward on that session instead of opening a new window; without it, it opens a browser window as before.

## Alfred workflow

One Alfred keyword, **`cs`**, to find a session and jump to it, open reins, or start a session on a ticket, a PR review or a Datadog alert, without touching the terminal first.

**Install:** `carriot alfred install` builds `Carriot.alfredworkflow` into `~/.local/state/carriot/` and opens it; Alfred asks whether to import it (it needs Alfred's Powerpack). Remove an older copy first so the old keyword doesn't linger. It expects carriot at `~/carriot` (`~/carriot/bin/carriot`). Everything the workflow does lives in `src/alfred.ts`, so changes to the list or its actions take effect as soon as they are on the checked-out branch; only a changed `alfred/info.plist` needs a re-import.

**Act on selected text (Universal Action).** Works in any app, Slack desktop included: select the text (a ticket link, a PR link, a monitor link or any sentence), press Alfred's Universal Actions hotkey (set it in Alfred Preferences → Features → Universal Actions) and pick **Carriot: act on selection**. It does what the first row of `cs` would for that text: jumps to the session already on the ticket, PR or monitor, otherwise starts the session the text asks for, otherwise starts a session whose first prompt is the text. The same from a shell: `carriot alfred act "<text>"`.

**What `cs` shows:**

| You type | The list |
|---|---|
| nothing | **Reins** (with how many sessions wait on you), then running sessions in reins order (needs you first), then the ones that ended in the last week |
| a word or two (`drift`, `abc-12`, `321`, `api#321`) | the sessions that match, best first; `rein` keeps Reins on top |
| a Linear link or ticket id (`ABC-12`) | sessions on that ticket, then **Start a session for ABC-12** |
| a PR link or `repo#123` / `owner/repo#123` | sessions on that PR, then **Review repo#123** |
| a Datadog monitor link (`https://app.datadoghq.com/monitors/123?group=…`, as alert notifications link it) | sessions that mention that monitor, then **Investigate Datadog monitor 123** |
| any other text that is not one of the above (`why does the drift monitor fire`) | the sessions that match, then **Start a session named why-does-the**, which runs the text as its first prompt |
| `?` then a question (`? why is the drift alert firing`) | just **Ask the scout: …**: the question goes to the scout's popup, and the terminal comes forward. The scout starts if it is not running; a running one gets the question submitted |

The search covers the session name, ticket id and title, PR number (`123`, `api#123`) and title, repo, branch, working folder and latest prompt; PR links in a session's latest messages count too. Words are fuzzy-matched on names and ids, and matched as plain text in titles and prompts, the same as `/` in reins.

Each session row shows a state dot (🔴 needs you, 🟡 your turn, 🟢 working, 🔵 planning, ⚪️ idle, ⚫️ ended), its name, and below it the state and age, the ticket and its title, and the PR badge.

**Actions:**

| Key | On a session | On Reins | On Start / Review |
|---|---|---|---|
| enter | jump to it: unparks it, attaches a background session, resumes an ended one, and brings the terminal forward | switch to the reins session (started if needed), as with `prefix T` | start a new agent in the hub and bring it forward (every start runs a prompt: Review, Investigate, Start for a ticket, and Start named with the typed text) |
| ⌘ | open its PR on GitHub | | |
| ⌥ | open its Linear ticket | | |
| ⌃ | open it in the dashboard app (`carriot://focus/<id>`, needs Carriot.app) | open the dashboard app | |

⌘ and ⌥ do nothing when the session has no PR or no known ticket link, and their subtitles say so.

**Starting sessions.** *Start a session for ABC-12* runs `/carriot:new ABC-12`; *Review repo#123* runs `/review-pr <what you pasted>`. Both open a window in the `carriot` tmux session (`CARRIOT_HOME_SESSION` overrides the name), named after the ticket (`abc-12`) or the PR (`review-repo-123`), in the hub with permission prompts skipped like `carriot new`, and bring the terminal forward. If that session does not exist, it is created and the window goes in it. A session already on that ticket or PR is listed first, so enter goes back to it instead of starting a duplicate. With a short `repo#123` the new agent works out the owner; a pasted link needs no guessing.

*Investigate Datadog monitor 123* opens a window named `alert-123` whose first message gives the agent the link as pasted (its query string says which group and time range fired) and asks it to read the monitor and what it saw through the Datadog tools, find the trigger, check related logs, metrics, traces and recent deploys, and report the likely cause and whether it needs action. It is told to stay read-only and to come back to you before creating tickets or starting a fix. Links on `datadoghq.com`, `datadoghq.eu` and `ddog-gov.com` (any subdomain, `/monitors/<id>` or `/monitors#<id>`) are recognised; other Datadog links, such as dashboards, are not. The same monitor firing again lists the earlier session first.

*Start a session named why-does-the* starts an agent in the hub whose first prompt is the text as typed, in a window named after its first three words (lowercased, with runs of other characters turned into hyphens). Use it for work that is not a ticket, a PR or a monitor; it is the last row, so when some sessions match, arrow down to it.

**Behind the scenes.** The workflow calls three subcommands, all usable from a shell:

- `carriot alfred sessions [query]`: the list, as Alfred script-filter JSON.
- `carriot alfred go <arg>`: the action (`session:<id>`, `reins:`, `new:<TICKET>`, `review:<PR>`, `alert:<url>`, `prompt:<text>`, `scout:<question>`, `open:<url>`); it prints a line for Alfred's notification (`started abc-12`, or what went wrong).
- `carriot alfred install [--no-open]`: builds the package.

The terminal brought forward is `CARRIOT_TERMINAL_APP` (default WezTerm). Ticket titles in the list come from Linear when a key is configured (see below). Jumping and starting need the tmux server running.

## Standing sessions

Work you keep open all the time can have a session of its own that one command opens or focuses. They live in their own tmux session (`carriot-standing`, `CARRIOT_STANDING_SESSION` overrides the name), apart from the ones you check on all day. No key opens one by default: the review board and the monitors popup replaced the two that used to have keys.

`carriot standing` lists the defined sessions and whether each runs; `carriot standing <name>` starts one when it is not running, focuses it when it is, and from inside it goes back to the session you came from (like reins). A session whose agent exited and left a shell is replaced by a fresh one. A window is found by a mark carriot sets on it, so the agent renaming its window does not lose it; after a tmux restore, which drops the mark, it is found by its window name.

**Definition:** a local, untracked file, `~/.config/carriot/standing.json` (`CARRIOT_STANDING_CONFIG` overrides the path), because the prompts can hold search links and team names. Each key is a session name, with its first `prompt`, an optional `category` and an optional `cwd` (default: the carriot root, so the hooks apply):

```json
{
  "release-watch": { "category": "misc", "prompt": "Watch the release thread and tell me when something needs me; recheck every ~15 minutes." }
}
```

Rechecking is the agent's job, written into the prompt (carriot does not schedule anything). The sessions start with permission prompts skipped, like `carriot new`, and without the "started by" note, since they report to nobody in particular. To bind one to a key, add a `bind` line for `carriot standing <name>` to your tmux config.

## Categories

Every session has a category, a tag for what kind of work it is:

| Category | For |
|---|---|
| `dev` | normal development work: a ticket or a feature, up to its PR |
| `review` | PR reviews, one at a time or a queue of them |
| `alert` | investigating a monitor or an alert |
| `misc` | everything else: planning, debugging a Slack thread, carriot itself |

Reins shows it on each row after the state (`your turn · review · api#9 ✓`) and in the detail header, the dashboard as a chip, `carriot ls` as a column, and Alfred after the state in the subtitle. Each one also finds sessions by it: `/` in reins, the picker, and `cs review`.

**Where it comes from**, first match wins:

1. What it was started for. `cs` sets `dev` for *Start a session for ABC-12*, `review` for *Review repo#123* and `alert` for *Investigate Datadog monitor 123*; `carriot new --category C` does the same for agents that start sessions. It travels as `CARRIOT_CATEGORY` in the new agent's environment, which its hooks read, so it also covers `/clear`.
2. The first prompt of the session, when nothing was set: `/review-pr` or `/review-queue` is `review`, `/carriot:new <TICKET>` is `dev`, and a Datadog monitor link is `alert`. Only the first prompt counts, so a session that later runs `/review-pr` stays what it was.
3. What the work says, worked out each time rather than stored: a `sessions/review-<repo>#<n>/` folder is `review`, a session with a ticket is `dev`, anything else is `misc`.

**Changing it:** `t` in reins cycles the selected session through the four, or `carriot tag [name|id] <category>` sets it (no name means this pane; `--clear` goes back to what the work says; `carriot tag <name>` shows it). A category set by hand replaces whatever was there. The words `implementation` and `impl` also work for `dev`.

**In reins**, two keys change how the list looks, next to `s` for the sort order:

- `v` groups the list by category (`DEV`, `REVIEW`, `ALERT`, `MISC`, each with how many of its sessions need you) instead of by state. Inside a group, sessions keep the usual order: needs you first, longest waiting first, idle ones last and dimmed. Lost and ended sessions stay in their own group at the bottom. The rows then show the state without the category, which the group already says. The choice is remembered between launches.
- `f` shows one kind only, cycling `dev` → `review` → `alert` → `misc` → everything. The header says which kind is on (`review only`) and how many sessions in the hidden kinds are waiting on you (`+2 need you elsewhere`), so a filter never hides something urgent. It starts clear on every launch, and jumping to a session from tmux clears it when that session would be hidden.

Both work together with `/` search, and `j`/`k`, `g`/`G` and the cursor follow what is drawn.

## Tickets and PRs

Each session shows what it is working on: the ticket (from its `sessions/<TICKET>/` folder or a Linear-style branch), the branch, and the PR with its CI and review state. Reins puts a badge on each row (`#9936 ✓ approved`, `#9668 ✗`, `#9939 … changes`) and a ticket and PR line in the detail pane; the dashboard shows the same, and `/` finds sessions by ticket or PR reference (`ABC-12`, `api#321`). The picker (`prefix F`, `cmd+g`) shows the same ticket and PR reference on each row, so it finds them too. Review sessions (`sessions/review-<repo>#<n>/`) show the PR under review. When an agent has wandered back to the hub root, the last session folder in its conversation is used.

A watcher (`carriot watch`, started by `carriot.tmux`; one copy at a time) checks every 2 minutes with `gh`. When CI starts failing, changes are requested or new comments or reviews arrive from someone other than you, the session turns red, moves into "Needs you" and notifies you; your next prompt in that session clears it, and a CI flag also clears once checks pass. Approvals and merges notify without flagging. The first look at a PR only records a baseline. Merge-gate checks (names containing "mergeable") are not counted as CI, and comments from noisy automation are ignored.

Ticket titles and statuses come from Linear when a key is available: `CARRIOT_LINEAR_API_KEY` / `LINEAR_API_KEY`, or a keychain item: `security add-generic-password -s carriot-linear -a "$USER" -w <key>`. Without one, only the ticket id is shown. `carriot prs` refreshes once and prints the list.

## Triggering monitors

`prefix W` / cmd+shift+m (or `M` in reins) opens a popup of the monitors that are triggering and not muted, most urgent first (priority, then status). It replaces the old `monitor-overview` agent session: nothing runs an agent to watch them, the list refreshes by itself. `carriot monitors` opens it from a shell; `carriot monitors list [--json]` prints it.

**Setup:** `~/.config/carriot/monitors.json` (`CARRIOT_MONITORS_CONFIG` overrides the path; local and untracked, since the search holds team names) holds your monitor list link, the one you would open in Datadog with the filters set:

```json
{ "url": "https://<your-org>.datadoghq.com/monitors/manage?q=team%3A…%20status%3Aalert" }
```

Its host is where links to monitors point, and its `q` is the search; carriot adds `AND muted:false`. Instead of `url` you can give `host` and `query`. `mcpUrl` and `model` are optional.

**Where the list comes from**, first that works:

1. **Datadog's API**, when both keys exist: `DD_API_KEY` and `DD_APP_KEY`, or keychain items `carriot-datadog-api` and `carriot-datadog-app` (`security add-generic-password -s carriot-datadog-api -a "$USER" -w <key>`). The application key only needs the `monitors_read` scope (Datadog → Organization Settings → Application Keys; an API key is under API Keys). `DD_SITE` overrides the site, which is otherwise taken from your link's host. Refreshes every minute.
2. **A headless Claude call through the Datadog MCP** you are already logged in to, limited to that server's monitor search (`CARRIOT_MONITORS_MODEL`, default the scout's model, so the default needs an OpenRouter `ANTHROPIC_BASE_URL` too). About 10 seconds a refresh, a few thousand tokens, so it refreshes every 10 minutes.

Either way the list lives in carriot's database and the watcher keeps it fresh (once the config exists), so the popup opens on it at once, says how old it is in its first line, and swaps in a fresh one when it is older than the refresh interval and Datadog answers; a failed refresh keeps the last list and shows the error. `carriot monitors refresh` fetches by hand.

Automatic refresh can be turned off: ctrl-t in the popup, or `carriot monitors auto on|off|toggle`. The setting lives in carriot's database, so the watcher and every popup share it, and it survives restarts. With it off the list stays as it was, the first line says `auto-refresh off`, and nothing fetches until you ask (ctrl-r or `carriot monitors refresh` always fetch). Turning it back on fetches at once when the list is stale.

**Keys:** enter jumps to the session looking into that monitor (the one named `alert-<id>`, or whose first prompt links it), and starts one when there is none: the same read-only investigation as *Investigate Datadog monitor* in Alfred. ctrl-o opens the monitor in Datadog, ctrl-r refreshes, ctrl-t turns automatic refresh on or off, esc closes. Each row shows priority, status, the session on it, the name and its team and service.

## Review board

`prefix B` / cmd+shift+b (or `B` in reins) opens the board for your review queue: the new PRs that need you, the reviews carriot ran on them, and what you decided on the ones you reviewed lately. You work through it with the keyboard: a PR comes in, gets reviewed without posting anything, and waits for you to approve it silently, approve it with nitpicks or request changes. `carriot reviews` opens the board from a shell; `carriot reviews list [--json]` prints it.

**The flow**

1. **Discovery.** carriot runs your saved GitHub search itself (the watcher does, every couple of minutes, and opening the board does when it is stale) and keeps the PRs that need you. It splits an `(A OR B)` group of the search into one query per alternative, as GitHub's search needs, and applies the review-queue skill's filters: automation authors, PRs already decided on their current head (a team's request is met only by one of its members), your own comment when the author has not pushed since (waiting on the author), and PRs with open Medium+ findings from review bots. `carriot reviews queue` prints what it found and what it skipped, with the reason.
2. **Review.** With auto-review on, each new PR (and each PR whose head moved) gets an unattended review: a worktree in the hub (`sessions/review-<repo>#<n>/<repo>`, detached on the PR head) and a headless Claude running your `review-pr` skill (`CARRIOT_AGENT_MODEL`, by default the same model as new sessions). Up to `CARRIOT_REVIEWS_CONCURRENCY` (2) run at once, and a review stops after `CARRIOT_REVIEWS_TIMEOUT_MINUTES` (30). The review is told to post nothing, and it cannot: its `gh` is `review/gh`, which only reads GitHub (it refuses `pr review`, `pr comment`, `pr merge`, any `api` call that is not a GET, any GraphQL mutation, and the rest). It has no way to edit files or push either. It ends with a verdict, a summary, blockers and drafted inline comments, which carriot stores as a proposal. The whole conversation is kept in `reviews/` next to the database (`ctrl-l`). **Auto-review starts off**: ctrl-t turns it on and off, and enter on a queued PR reviews that one now whatever the switch says.
3. **Decide.** Enter on a PR with a finished review opens a chooser: *Approve silently* (no text, no comments), *Approve with N nitpicks*, *Request changes* (every comment, blockers first), each marked ★ when it is what the review proposed, plus *Review it again*, *Dismiss without posting* and *Open on GitHub*. The preview shows exactly what the choice would post, including what it leaves out (approving with nitpicks does not post the blockers, and says so). Nothing is posted by choosing: you confirm with a final `y`. Every posted text starts with 🤖️, nitpicks with `nitpick:`. A comment on a line GitHub cannot take (outside the diff) goes into the review text instead. Posting is refused when the PR moved since the review (the comments may no longer match the code) or is no longer open; review it again then.

   Two keys skip the chooser for the common case. **ctrl-y** approves the highlighted PR silently: it shows what goes out (and what that leaves out, such as nitpicks or the blockers of a review that asked for changes) and waits for `y`. **alt-y** approves silently every PR the board shows for what you typed that is `ready: approve` or `ready: approve + N nits` (a finished review proposing approval with no blockers; nitpicks are dropped): one screen lists them and one `y` posts them all. A PR that moved or closed in the meantime is refused and reported, and the rest still go. Narrow the list first by typing (`infra`, an author) to approve just those.

A row shows the resolution, the PR, its author, Specter's score and what still blocks the PR (the tags of *Open pull requests*). Highlighting one shows everything: the resolution and why, a short summary, the blockers the review found, its drafted inline comments, the PR's merge state, the other reviewers, and your own review.

| Resolution | Means |
|---|---|
| `ready: approve` / `ready: approve + N nits` / `ready: request changes` | the review is done and waits for your decision (`confirm: …` is the same for a proposal a session you ran recorded) |
| `review failed` | the review did not finish (error in the preview, log on `ctrl-l`); enter runs it again, up to two tries on their own |
| `reviewing…` | a review is running now |
| `queued` / `queued (auto off)` / `head moved: queued` | it needs a review and has none yet |
| `author pushed` / `head moved` | new commits since you requested changes / approved: it needs another look |
| `changes requested` | your request still stands on the current commit: waiting on the author |
| `commented` | you commented without a verdict |
| `approved` | approved on the current commit, waiting to merge (dismissed from the board) |
| `skipped` | dismissed, or skipped by a session with its reason |
| `merged · changes`, `closed · commented` | finished, with what you decided (every merged PR is dismissed, and so is `closed · approved`) |

**Dismissed:** a PR you approved needs nothing more from you, so it is left off the board, open or merged, and so is any merged PR, whatever you decided on it; the header says how many, and `ctrl-a` shows them (`ctrl-r` hides them again, and `carriot reviews list --all` prints them). A head that moves after your approval brings the PR back. A PR closed without merging stays unless you had approved it.

**Setup:** `~/.config/carriot/reviews.json` (`CARRIOT_REVIEWS_CONFIG` overrides the path; local and untracked, since it names teams and bots):

```json
{
  "url": "https://github.com/pulls/search?q=…",
  "ignoreAuthors": ["renovate", "dependabot"],
  "findingBots": { "specter": ["Critical", "High", "Medium"], "coderabbit": ["Critical", "Major"] }
}
```

`url` is your queue search as the browser shows it (or give `query`). `ignoreAuthors` are parts of logins whose PRs are not reviewed; `findingBots` say which bots' open threads, at which severities, hold a PR back. The repository of a PR must be cloned in `.base/` (`bin/add-repo <owner>/<repo>`); the owners found there, or `CARRIOT_PR_OWNERS`, limit the search.

**Where the rest comes from:** GitHub for everything it knows (your latest decisive review, whether the head moved since, the PR's checks, threads, conflicts and Specter, which PRs you reviewed: your own are left out), kept in carriot's database and refreshed by the watcher like the PR and monitor lists. A review session you run yourself can add to it with `carriot reviews note <owner/repo#N | PR link> --state proposed|posted|skipped --verdict … --summary … --blocker … --reason …` (see "Recording in carriot" in the skill): a verdict proposed but not posted, a PR skipped and why. A noted PR shows at once, before GitHub has been asked; fields you leave out keep their value; notes older than the window drop out.

**Keys:** enter acts on a PR (the chooser above; reviews a queued or failed one now; for the rest, jumps to the session working on it, or opens it on GitHub when there is none); ctrl-y approves the highlighted PR silently and alt-y every ready one shown (both ask first); ctrl-t turns auto-review on and off; ctrl-l shows a review's log; ctrl-e starts a `/review-pr` session for the PR (or jumps to one); ctrl-o opens the PR on GitHub; ctrl-a shows the approved and merged ones; ctrl-r refreshes; esc closes. The review worktrees stay in the hub until you remove them.

## Open pull requests

`prefix M` / cmd+shift+g (or `P` in reins) opens a popup with every open PR you authored on GitHub and what keeps it from merging, worst first. `carriot mine` does the same from a shell; `carriot mine list [--json]` prints the list.

Each row shows a status dot, the PR (`infra#12381`), its blockers as short tags, the carriot session working on it (`→ name`, or `no session`) and the title. The preview below the list spells every blocker out:

| Tag | Means |
|---|---|
| `conflict` | merge conflicts with the PR's base branch |
| `ci✗N` | N failing checks: the required ones, or every check when the only required one is the merge gate (which is never counted as CI, see Tickets and PRs). A name that ran twice counts as passing when any run passed, so a cancelled, superseded run does not block |
| `opt✗N` | N failing checks that are not required (shown in amber) |
| `changes` | changes requested |
| `threads N` | N unresolved review threads; the preview lists file, line, author and the first words |
| `specter✗` | Specter has not approved; the preview adds what the merge gate says about it |
| `review` | Specter approved but GitHub still wants a person's approval |
| `behind` | the branch is behind its base |
| `gate` / `blocked` | the merge gate is failing, or branch rules block it, with nothing above to explain it |
| `ci…N` | N checks still running (not a blocker) |
| `draft`, `queued`, `auto-merge` | informational |

Red tags stop a merge until you act; amber ones are for you or a reviewer to resolve. A PR with no tags is `ready`; `queued` means it is in the merge queue.

**Keys:** enter jumps to the carriot session on that PR (matched by PR number, else by branch), unparking or attaching it like `carriot jump`, and opens the PR on GitHub when no session has it; ctrl-o always opens it on GitHub; ctrl-r refreshes; esc closes the popup. The popup opens on the last list straight away and refreshes in the background.

**Which PRs:** those in the owners of the repos cloned in `.base/`, so forks and old contributions elsewhere stay out. `CARRIOT_PR_OWNERS=a,b` (or `all`) overrides that. Specter is any reviewer whose login starts with `specter` (`CARRIOT_PR_REVIEW_BOTS`). Everything is read from carriot's database: the watcher refreshes the list every couple of minutes (two `gh` calls however many PRs there are: your open PRs, then one GraphQL query for their details, including which checks are required), and opening the popup refreshes it too when it is older than `CARRIOT_PR_MINE_FRESH_SECONDS` (45). The popup always opens on the stored list at once, says how old it is in its first line, and swaps in the fresh one when GitHub answers; if GitHub fails, the last list stays with the error shown. `carriot mine refresh` fetches by hand.

## Notifications

A macOS notification fires when a session **starts** needing you: needs approval, has a question, plan or PR ready for review (with a sound), or your turn (silent). It says the session name, what's needed and the detail (the command, the question, the plan or PR title, the agent's last line). Clicking it jumps to the session, unparking or attaching it first. It is skipped when you are already looking at that session (its pane on screen and the terminal app in front), new and resumed sessions stay quiet so a reboot resume does not fire one per agent, and a notification withdraws itself once its session no longer needs you. `CARRIOT_NOTIFY=blocked` skips "your turn", `off` silences them. Uses `terminal-notifier` (falls back to a plain notification without click-to-jump). macOS ignores its `-appIcon` and shows the sending app's icon, so carriot sends through `carriot.app`, a copy of terminal-notifier.app with the icon from `assets/` (generated by `bun assets/pixel-icons.ts`, which writes `icon.svg`, `icon.png` and `icon.icns`; the dashboard tab uses `icon.svg` too), built next to the database on first use; macOS asks once whether "carriot" may send notifications.

## Aging

A session with no hook activity (prompt, tool call, reply) for 24 hours is **idle**: reins lists it in a dimmed group at the bottom whatever its state, tmux shows a grey `○` for its window, the picker and dashboard list it last, and `prefix b` reaches it only when no active session is waiting. Ages are brighter the fresher they are (under 2h bright, under a day normal, older dim), and `s` in reins switches between longest-waiting-first and most-recent-first.

## Resume after a crash or reboot

**After a reboot you don't need to do anything.** tmux-continuum restores your windows when tmux starts, and tmux-resurrect then runs `carriot resume --lost` (the `@resurrect-hook-post-restore-all` line in `carriot.tmux`), which reopens every session lost in the last day in its restored window. If one is missing: `prefix R` (or `R` in reins) resumes everything lost in the last day; for older ones open reins, press `e`, and `enter` on each.

Carriot records how each session ended: **lost** (its pane or tmux server vanished without the agent exiting on purpose: crash, reboot, killed window), **closed** (`carriot close`), **exited** (`/exit`, Ctrl-D) or replaced (`/clear`, `/resume`). Pane ids restart with a new tmux server, so each session also remembers which server it ran under; a restart can't make an old session look alive in an unrelated pane.

- **Reins** lists sessions lost in the last day in a LOST group, with a `↻ N lost` hint in the header. `enter` resumes one, `R` resumes all of them, `e` shows every session ended in the last week.
- **`carriot resume <name>`** reopens one; **`carriot resume --lost`** (or `prefix R`) reopens everything lost in the last day.

Resuming runs `claude --resume <id>` from the directory the session was started in (recorded by the hooks, or read from its conversation file), with `--dangerously-skip-permissions` if it ran in bypass mode. If tmux-resurrect already brought back an empty window with the same name, the session resumes there instead of opening a duplicate. Background sessions resume with `claude --bg --resume`.

## Background sessions

A session can keep running with no window in your tmux sessions, and carriot reconnects you to it later:

- **Parked** (`prefix P`, `p` in reins, `carriot park`): the window moves into a hidden `carriot-parked` tmux session; a pane that shares its window leaves alone. Works for any agent and lasts as long as the tmux server.
- **Claude background sessions** (`claude --bg "…"`): run outside tmux entirely. Carriot lists them via `claude agents --json` and reads their terminal through `claude logs`. Parking one closes its attach window; the session keeps running.

To end a session and remove its pane in one go: `carriot close [name]` (`prefix X`, `x` in reins). Background sessions are stopped with `claude stop`. The conversation stays resumable with `claude --resume`.

Jumping to either (`enter`, `carriot jump`, `carriot next`) reconnects first: a parked window moves back into your current tmux session, and a background session gets a window running `claude attach`.

## States

| State | Meaning |
|---|---|
| `needs_approval`, `question`, `plan_review`, `pr_review` | blocked on you |
| `waiting` | turn finished, your move |
| `working` | busy (shown as "planning" in plan mode) |
| `ended` | session ended or its pane is gone; purged after 7 days |

## Setup

Hooks live in `carriot/.claude/settings.json`. All except the Bash PR gate run with `async: true`, so they never slow the agent. `hook-pr-gate` exits in bash unless the command contains `gh pr create`.

tmux: everything lives in `carriot.tmux`. It appends the state dot to your existing window formats and binds `prefix O` (dashboard on the current session), `prefix T` (reins), `prefix F` (picker popup), `prefix b` (jump to the session waiting longest), `prefix P` (park), `prefix A` (new agent), `prefix X` (close agent and pane, asks first), `prefix R` (resume lost sessions, asks first), `prefix S` (scout popup from anywhere), `prefix M` (open PRs popup, see Open pull requests), `prefix B` (review board, see Review board), `prefix W` (triggering monitors popup, see Triggering monitors) and `prefix G` (cheatsheet; also `carriot help`). Load it at the end of `~/.tmux.conf`:

```tmux
source-file -q ~/carriot/tools/carriot/carriot.tmux
```

To turn it off, comment that line out and restart tmux. A plain reload restores your formats but keeps the bindings until the server restarts.

WezTerm: `carriot.wezterm.lua` maps CMD shortcuts onto those tmux bindings (cmd+shift+t new agent, cmd+b next waiting, cmd+shift+a reins, cmd+g picker, cmd+shift+p park, cmd+shift+w close, cmd+/ cheatsheet, cmd+shift+o dashboard, cmd+shift+s scout, cmd+shift+g open PRs, cmd+shift+b review board, cmd+shift+m triggering monitors). Load it at the end of `wezterm.lua`, passing the dotfiles `keys` helper:

```lua
local carriot_ok, carriot = pcall(dofile, os.getenv("HOME") .. "/carriot/tools/carriot/carriot.wezterm.lua")
if carriot_ok then carriot.apply(config, keys) end
```

Chrome profile for links: clicking a link in WezTerm opens it in the Chrome profile named by the first matching rule in `~/.config/carriot/chrome-profiles.lua`, which stays out of the repo. Each rule is `{ prefix = "https://...", profile = "<directory>" }`, where `profile` is the directory under `~/Library/Application Support/Google/Chrome/` (`Default`, `Profile 2`, …). The file is read on every click, so edits apply without reloading WezTerm. Links that match no rule, including `carriot://`, keep WezTerm's default opener.

The rule's prefix is read from `CARRIOT_CHROME_PROFILE_PREFIX`, so the URL prefix stays out of the file too. Unset, the rule is skipped. WezTerm only sees the environment it was launched with: a WezTerm started from the Dock needs `launchctl setenv CARRIOT_CHROME_PROFILE_PREFIX <prefix>` (or a relaunch after setting it in a shell), and a restart picks up a change.

New sessions: `carriot new [prompt]` (or `prefix A`, `a` in reins) opens a tmux window next to the current one running `claude --dangerously-skip-permissions` from the carriot root, so the hooks apply. `--bg` starts a background session instead, `--here` uses the current directory, `--safe` keeps permission prompts. `-d` / `--detach` opens the window without switching to it and prints the result. Agents use it to spawn a session for you to attach to later: the hub `CLAUDE.md` tells a management session to run `carriot new -d --name <desc> '/carriot:new <TICKET>'` instead of doing the work itself.

Optional: `brew install glow git-delta` for nicer plan and diff rendering in the terminal.

## Environment

| Variable | Default | Effect |
|---|---|---|
| `CARRIOT_DB` | `~/.local/state/carriot/carriot.db` | database path |
| `CARRIOT_PORT` | `7777` | dashboard port |
| `CARRIOT_PR_POLL_SECONDS` | `120` | how often the watcher checks PRs |
| `CARRIOT_PR_IGNORE_CHECKS` | `mergeable` | comma-separated check-name fragments that are not CI |
| `CARRIOT_PR_OWNERS` | owners of the `.base/` clones | whose PRs `carriot mine` lists (comma-separated, or `all`) |
| `CARRIOT_PR_MINE_FRESH_SECONDS` | `45` | how old the PR list may be before `carriot mine` fetches again |
| `CARRIOT_PR_REVIEW_BOTS` | `specter` | reviewer login prefixes that count as Specter in `carriot mine` |
| `CARRIOT_PR_IGNORE_AUTHORS` | `github-actions,linear-code,…` | comment authors that do not count as review activity |
| `CARRIOT_NOTIFY` | `all` | `blocked` skips "your turn" notifications, `off` silences them |
| `CARRIOT_STALE_AFTER_HOURS` | `24` | no activity for this long moves a session to the idle group |
| `CARRIOT_PR_GATE` | on | set to `0` to record PR previews without forcing a confirmation |
| `CARRIOT_DEBUG` | off | log raw hook payloads to the `events` table (last 1000) |
| `CARRIOT_TERMINAL_APP` | `WezTerm` | app brought to front when jumping from the dashboard |
| `CARRIOT_AGENT_MODEL` | `openrouter/auto` | model for new agents (`carriot new`, `prefix A`, `a` in reins); the default needs an OpenRouter `ANTHROPIC_BASE_URL` |
| `CARRIOT_AGENT_CONTEXT_TOKENS` | `1000000` with `openrouter/auto` | context window new agents assume (`CLAUDE_CODE_MAX_CONTEXT_TOKENS`); Claude Code doesn't know the auto router's window. Empty leaves Claude Code's guess |
| `CARRIOT_SCOUT_MODEL` | `deepseek/deepseek-v4.1-flash` | model for the scout; the default needs an OpenRouter `ANTHROPIC_BASE_URL`, otherwise use e.g. `haiku` |
| `CARRIOT_SCOUT_WIDTH` / `CARRIOT_SCOUT_HEIGHT` | `80%` | size of the scout popup |
| `CARRIOT_SCOUT_SESSION` | `carriot-scout` | tmux session the scout runs in |
| `CARRIOT_REVIEWS_DAYS` | `14` | how far back the review board looks |
| `CARRIOT_REVIEWS_CONFIG` | `~/.config/carriot/reviews.json` | your review queue search, ignored authors and review bots |
| `CARRIOT_REVIEWS_CONCURRENCY` | `2` | how many unattended reviews run at once |
| `CARRIOT_REVIEWS_TIMEOUT_MINUTES` | `30` | how long an unattended review may run |
| `CARRIOT_REVIEWS_FRESH_SECONDS` | `45` | how old the review board's list may be before it is fetched again |
| `CARRIOT_MONITORS_CONFIG` | `~/.config/carriot/monitors.json` | your monitor list link |
| `CARRIOT_MONITORS_MODEL` | the scout's model | model for the headless monitor refresh |
| `CARRIOT_MONITORS_FRESH_SECONDS` | `60` with API keys, `600` without | how old the monitor list may be before it is fetched again |
| `DD_API_KEY` / `DD_APP_KEY` / `DD_SITE` | | Datadog API access for the monitors view (or keychain `carriot-datadog-api` / `carriot-datadog-app`) |
| `CARRIOT_STANDING_SESSION` | `carriot-standing` | tmux session for standing sessions |
| `CARRIOT_STANDING_CONFIG` | `~/.config/carriot/standing.json` | where standing sessions are defined |

Hook failures are appended to `errors.log` next to the database and never affect the agent.

## Keep it checked out

Carriot runs from this repo's working tree: the hooks in `.claude/settings.json`, the tmux and WezTerm bindings and the resurrect hook all call `bin/carriot`. Keep a branch that contains `tools/carriot` checked out in `~/carriot` (main has it); switching to one without it breaks the hooks until you switch back.

## Development

```sh
bun test
bun run typecheck
```
