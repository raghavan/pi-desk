# Pi Desk

A local, single-user Mac app for the [Pi coding agent](https://pi.dev), in the style of Claude Code.
Everything except model inference runs on this machine; the app's server listens on `127.0.0.1` only.

Status: **R4 (reader and agent working together)** on top of the reader, the Mac app shell and Phases 1 to 3. See [PLAN.md](PLAN.md).

## The reader

Click a file name and it opens on the right, read-only: an entry of an `ls` or `find` listing, a `grep` hit
(opens at that line), the path in a `read`, `edit` or `write` card, or a file name in one of Pi's replies.
One file at a time, no tabs.

| To | Do |
|---|---|
| Open a file by name | ⌘P, type part of the name or path, Enter |
| Go to a definition | ⌘-click a name, or F12 with the cursor on it |
| See every use of a name | ⇧F12, or the "references" button; click a line to go there |
| Jump within the file | Click a chip in the outline above the code, or ⌘⇧O |
| See a type and its doc comment | Hover over a name |
| Go back and forward | The ← → buttons, or ⌃- and ⌃⇧- |
| Ask Pi about what you are looking at | ⌘L, or the "ask Pi" button, then type your question |
| Have the reader show each file Pi touches | The "follow Pi" button (off unless you turn it on) |
| Hide and show the reader | ⌘\ |

**What you are viewing goes with your prompt.** While the reader is open, a chip above the prompt box says what
will be attached: the file, the line or lines, the declaration they are in, and the selected text if you selected
any. Click the chip to leave it out. The message you sent shows the same chip; click it to return to that place.

**A change Pi asks permission for opens in the reader as a diff**, before you answer: the file as it is, and what
it would become. Allow or deny in the conversation, as before. After you allow it, the diff stays as the record
of what was applied; "open file" shows the file as it now is.

Navigation works for TypeScript and JavaScript. Other file types open with syntax colouring only.
Nothing is indexed in advance: the language server starts the first time you open such a file, keeps one
file open at a time, and loads only the project that file belongs to.

## What the agent may do

| Tool | Rule |
|---|---|
| `read`, `ls`, `grep`, `find` | Run without asking, inside the project folder only |
| `write`, `edit` | Ask first. "Allow for the session" covers all later file changes in the project |
| `bash` | Asks first, showing the whole command. "Allow for the session" covers that exact command only |
| Anything else, and any path outside the project | Blocked. You are not asked |

Session permissions live in the Pi process's memory: restarting the agent or the server clears them.

A shell command cannot be confined to the project folder, which is why `bash` always shows you the command.
Read it before allowing it.

## Run

Requires Node 24+ and a Pi login (`npx pi auth check --provider openai-codex` should print `ready`;
if not, run `npx pi auth login openai-codex` yourself).

```bash
npm install     # once, in this folder
npm link        # once: puts the `pi-desk` command on your PATH
```

Then, from any project:

```bash
cd ~/code/my-project
pi-desk
```

The Pi Desk app opens on that folder and the terminal is free again. `Enter` sends, `Shift+Enter` adds a line,
`Esc` stops. Quit the app to stop the agent.

- The project is the folder you are in (or `--project <dir>`). It will not start in your home folder or a folder
  that contains it: the agent can read everything in its project without asking.
- **File → Open Folder… (⌘O)** and **File → Open Recent** switch the window to another project.
- Each `pi-desk` starts its own app instance, so several projects can be open side by side.
- `pi-desk --browser` runs the server in the terminal and uses a browser tab instead of the app.
  `pi-desk --demo` plays the recording. `pi-desk --help` lists the options.
- The first run builds `dist/mac/Pi Desk.app` (a copy of Electron with our name and icon, pointing at this folder).
  You can also start it from Finder, but start it with `pi-desk` for now: an app started from Finder does not
  get your terminal's `PATH`, so commands Pi runs may not find your tools.
- The server's log is at `~/Library/Logs/Pi Desk/server.log` (Help → Show Server Log in Finder).
- `npm link` makes the command point at this folder, so the folder must stay where it is. Remove the command with
  `npm unlink -g pi-desk`.

### What the app window may do

The window is a browser that shows our own local server and nothing else. It has no Node or Electron access,
cannot open other windows or leave our server, is refused every device permission, and the browser side of the
app cannot look up any host name. `npm run app:check` starts the app hidden and tries each of these.

The commands below are for working on Pi Desk itself and must be run from this folder.

| Command | What it does |
|---|---|
| `npm start -- [--project <dir>] [--port <n>] [--ephemeral] [--open]` | Build the UI and run the server (what `pi-desk` does, without opening the browser) |
| `npm run dev -- [same flags]` | Same, with hot reload of the UI |
| `npm run demo` | Replay a recording with permission questions, an edit, a long command, failures and a write: no model, no tools run |
| `npm test` | Unit and integration tests (offline, no model calls) |
| `npm run typecheck` | TypeScript check |
| `npm run smoke` | End-to-end check against the real Pi and model (a handful of small model calls) |
| `npm run app:check` | Start the Mac app hidden and check its lock-down from the inside (`-- --bundle` checks the built app) |
| `npm run app:build` | Rebuild `dist/mac/Pi Desk.app` (needed after an Electron upgrade or moving this folder) |

## Keeping personal data out of the repository

This repository is private and may be made public later, so nothing personal or machine-specific is allowed
into it. Two git hooks (in `.githooks/`, switched on by `npm install`) enforce that on this machine:

| When | What is checked |
|---|---|
| Every commit | The staged files: contents and file names |
| Every push | Every commit being pushed: the lines it adds, its message, and the author and committer email. Then the type check and the tests (`PI_DESK_SKIP_TESTS=1 git push` skips those two only) |

What counts as a finding:

- a home folder path (other than placeholders such as a user called `me`), or a path that exists on one machine only
- an email address that is a person's
- your user name, your computer's name, your git name and email, read from this machine when the check runs
- an identifier issued by a model provider (response, message and call ids in recordings)
- a key or access token (the check's own patterns, plus `gitleaks` when installed)
- a public IP address or a phone number
- a word on your private list, `.pii-denylist` (copy `.pii-denylist.example`; the list itself is never committed)
- a commit whose author or committer email is not a no-reply address

| Command | What it does |
|---|---|
| `npm run check:pii` | Check every file git would track |
| `npm run ci` | The whole local CI: the PII check, the type check, the tests |
| `node scripts/pii-check.ts --history` | Check every commit of every branch. **Run this before making the repository public**: history becomes public too |

Something that is meant to be there goes in `pii-allow.json` with a reason, or gets a comment containing
`pii-ok: <reason>` on its own line. This repository uses a no-reply address for commits
(`git config user.email` here); a commit made with a personal address is refused at push.

What the check cannot see: images and other binary files, and anything it has no rule for. It is a net, not a proof.

## Layout

```
src/shared/     contract + state, used by both sides (pure, no I/O)
  pi-records.ts       Pi's stdout records: types + run-time validation
  protocol.ts         server <-> browser messages
  permission-wire.ts  the strings the permission gate and the server exchange through Pi
  queries.ts          the reader's questions and their answers
  viewing.ts          the "what you are viewing" header of a prompt: writing and reading it
  state/              AppState, actions, and the reducer
bin/pi-desk.js  the `pi-desk` command: checks, builds what is stale, opens the app (or the server with --browser)
src/app/        the Mac app (Electron main process)
  main.ts             window, menu, project switching, lifecycle
  guards.ts           the lock-down rules, as plain functions
  server-process.ts   starts the server as a child process and waits for "ready"
  recents.ts          the Open Recent list
  self-check.ts       the app testing its own lock-down
src/server/     Node process
  transport/          JSONL framing; the Pi child process (spawn, correlate, crash)
  agent-host.ts       owns the state, supervises Pi, fans out to browsers
  web-server.ts       HTTP + WebSocket on 127.0.0.1, Host/Origin/token checks
  pi-launch.ts        how Pi is started (flags, tool allowlist, environment)
  startup.ts          project-folder check, opening the browser
  parent-link.ts      what the server tells the app that started it
  reader/             the reader's server side
    file-service.ts     reads files, inside the project only
    lsp-framing.ts      message framing of the Language Server Protocol
    code-intel.ts       client for the TypeScript language server
    file-list.ts        the project's files (git's list, or a bounded walk)
    reader-service.ts   answers the reader's questions
src/pi-extension/     code Pi loads into its own process
  policy.ts           what may run, what is refused, what must ask (pure)
  permission-gate.ts  applies the policy to every tool call and asks you
src/demo/             a stand-in for Pi that replays a recording (`npm run demo`)
src/client/     browser
  net/                WebSocket with reconnect
  state/              store + UI reducer (replica of the server state)
  view-model/         what a tool card says, how a diff is laid out, which text is a file link (pure)
  reader/             loads the Monaco editor, lazily
  view/               React components
scripts/        smoke test, app check, app bundle and icon builders, recording tools
  pii-check.ts        the PII check (files, staged changes, commits)
  pii/                its rules, and what it reads about this machine
.githooks/      pre-commit and pre-push: the local CI
test/           Vitest; fixtures are recorded real Pi output
```
