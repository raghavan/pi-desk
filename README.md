<p align="center">
  <img src="assets/icon.png" width="128" height="128" alt="Pi Desk logo: a green π on a dark rounded square">
</p>

<h1 align="center">Pi Desk</h1>

<p align="center">
  A local, single-user Mac app for the <a href="https://pi.dev">Pi coding agent</a>, in the style of Claude Code.<br>
  Everything except model inference runs on this machine; the app's server listens on <code>127.0.0.1</code> only.
</p>

**How it works, in four minutes.** A narrated walk through the parts: what Pi does and what Pi Desk does, the
four processes, the life of a prompt, the state, the permission gate, the code reader, and what happens when Pi
stops. It has captions, so it can be watched with the sound off.

https://github.com/user-attachments/assets/4a0c8b6b-e6ae-418d-832d-16cd8be27556

Status: **all planned phases built** — the agent (Phases 1 to 3), the Mac app (R1), the reader with navigation
(R2, R3), the reader tied to the agent (R4), and sessions and polish (R5). Images can be attached to a prompt
(added after the plan), and a conversation can start without a folder and take folders at any time. See
[PLAN.md](PLAN.md).

## The header

| Part | What it does |
|---|---|
| Session title | Click for this project's sessions, newest first: continue one, or start a new one |
| `context 18% · 105k tokens` | How full the model's context window is, and tokens used this session. Hover for the breakdown. Turns amber at 80% |
| Model name | Click to choose another model, or how much the current one thinks |
| Status | `ready`, `working`, `needs your answer`, or what went wrong |

A model or thinking level chosen here applies to the session. It does not change your Pi defaults.
Sessions and the model cannot be changed while Pi is working. Sessions are stored where Pi keeps them.

## Keys

| Key | Does |
|---|---|
| Enter, ⇧Enter | Send; new line |
| Esc | Stop the run |
| ⌘↵, ⇧⌘↵, ⌘D | Answer a permission question: allow once, allow for the session, deny |
| ⌘P | Open a file by name |
| ⌘L | Ask Pi about what the reader shows |
| ⌘\ | Hide and show the reader |

Pi's replies are drawn as Markdown: headings, lists, code blocks, tables. A file name in a reply opens in the reader.

## Images

Three ways to attach an image to your next message:

| How | What happens |
|---|---|
| The picture button beside Send | Opens the Mac file dialog **at your Desktop**, where screenshots are saved. Choose one or several |
| ⌘V in the prompt box | Attaches a copied image, such as a screenshot taken with ⌃⇧⌘4 |
| Drag files onto the window | Attaches them |

Each image appears as a small picture above the prompt box, with a × to remove it. Send works with an image and
no text. In the conversation, click an attached image to see it larger; click again or press Esc to close it.

| Limit | Value |
|---|---|
| Kinds | PNG, JPEG, GIF, WebP. The kind is read from the file's contents, not its name |
| Size | 20 MB a file. Pi scales an image down to at most 2000 by 2000 pixels before the model sees it |
| Number | 8 a message |

The images go to the model with your prompt, and Pi saves them in the session file as it saves the text. If the
current model is not listed as taking images, the prompt box says so.

In the browser form (`pi-desk --browser`) the button opens the browser's own dialog, and a web page cannot choose
the folder that starts in.

## Folders

A conversation does not need a folder to start, and can take more than one.

| You do | What happens |
|---|---|
| Open the app from the Dock or Finder, or run `pi-desk` in your home folder | A conversation opens at once. It asks for no folder; the header says "no folder" |
| Run `pi-desk` inside a project | The conversation has that project as its folder, as before |
| Press **+ folder** in the header, or **File → Add Folder to Conversation… (⇧⌘O)** | The Mac's folder dialog opens. The folder you choose is added to the conversation |
| Press the × on a folder in the header | The folder is removed |

Folders can be added and removed at any point, also while Pi is working: the change counts from Pi's next step.

- In an added folder Pi may do what it may do in the project: read and search without asking, and change files
  or run commands only after you allow it. Everywhere else stays blocked.
- Pi is told about the change with your next message. The message shows a small "folders" label for it.
- Pi's own working folder does not move, so Pi names files in an added folder by their full path.
- The folders belong to the conversation. Open it again later and they are back; a new session starts with none.
- Your home folder, and any folder that contains it, cannot be added.
- The reader lists and opens files of added folders too (⌘P).

In the app the folder always comes from the Mac's own dialog. The page can ask for that dialog but cannot name a
folder itself, so nothing shown in the window can add a folder you did not pick. In the browser form
(`pi-desk --browser`) there is no such dialog, and **+ folder** asks for the folder's path instead.

Which folders belong to which conversation is kept in `~/Library/Application Support/Pi Desk/session-folders.json`.
Conversations without a project live in `conversations/` beside it; that folder is Pi's working folder for them
and stays empty.

## What leaves your machine

**The app sends nothing about you, or about how you use it, to anyone.** There is no telemetry, no analytics, no
crash reporting, no update check and no feedback channel, and the app has no server of its own to send them to.

One thing uses the network, and only when you send a prompt: **Pi's request to the model provider you signed in
to.** It carries your prompt, any images you attached, the conversation so far, and whatever files and command
output the agent read on the way. Pi may also contact that provider to renew your sign-in. What the provider keeps is a matter between you
and them; this app cannot see or change it.

Commands you approve can use the network too (`npm install`, `curl`). You are shown each command before it runs.

| Part of the app | What stops it reaching the network | How that is checked |
|---|---|---|
| The window (Electron) | Every request to anything but the app's own local server is cancelled, in every browser session. Host names cannot be looked up. Anything addressed by number is sent to a proxy that does not exist. Crash reporting is off and there is no updater. | The app's self-check tries each of these from the inside (`npm run app:check`) |
| The local server | It has no code that connects to anything. It listens on `127.0.0.1` only. | A test lists every network call in the app's own source and fails if one is added (`npm test`) |
| The TypeScript language server | It runs inside macOS's sandbox with all network access denied by the kernel, and is told not to download type packages. | A test starts a program in that sandbox and watches a connection be refused |
| Pi | It is started with its own start-up requests off (`PI_OFFLINE`: no version check, no model list refresh), with no extensions and no MCP servers. Pi's terminal command for uploading a session is not available through this app. | Watched: idle, it opens no connection. During one prompt it opened one, to an address of `chatgpt.com` |
| Logs | One file on this machine, `~/Library/Logs/Pi Desk/server.log`. It is never sent anywhere. | — |

`npm run check:network` starts the app, lets it open a file, start the language server and switch projects, and
lists the sockets of every process it started, ten times a second. It passes only if every one was to this machine.

Outside the app's control: macOS may contact Apple when any app is first opened; installing (`npm install`)
downloads the dependencies; `npm run smoke` deliberately makes model calls.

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

- The project is the folder you are in (or `--project <dir>`). Your home folder, or a folder that contains it,
  cannot be a project: the agent can read everything in its project without asking. Run there with no folder
  named, `pi-desk` opens a conversation without a folder instead (see [Folders](#folders)).
- It reopens the project's last session. `pi-desk --new` starts with a new one instead; the session menu in
  the header switches at any time.
- **File → Open Folder… (⌘O)** and **File → Open Recent** switch the window to another project.
- Each `pi-desk` starts its own app instance, so several projects can be open side by side.
- `pi-desk --browser` runs the server in the terminal and uses a browser tab instead of the app.
  `pi-desk --demo` plays the recording. `pi-desk --help` lists the options.
- The first run builds `dist/mac/Pi Desk.app` (a copy of Electron with our name and icon, pointing at this folder).
  You can also start it from Finder or keep it in the Dock: it then opens a conversation without a folder.
  An app started that way does not get your terminal's `PATH`, so commands Pi runs may not find all your tools;
  starting with `pi-desk` avoids that.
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
| `npm run ci` | The whole local CI: the PII check, the type check, the tests, the network check |
| `npm run check:network` | Start the app and watch its sockets: nothing may leave this machine |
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
  images.ts           attached images: limits, reading the kind from the bytes, references instead of data
  folders.ts          the line that tells Pi which folders were added to the conversation
  viewing.ts          the "what you are viewing" header of a prompt: writing and reading it
  state/              AppState, actions, and the reducer
bin/pi-desk.js  the `pi-desk` command: checks, builds what is stale, opens the app (or the server with --browser)
src/app/        the Mac app (Electron main process)
  main.ts             window, menu, project switching, lifecycle
  guards.ts           the lock-down rules, as plain functions
  server-process.ts   starts the server as a child process and waits for "ready"
  recents.ts          the Open Recent list
  image-picker.ts     makes the attach button open the Mac file dialog at the Desktop
  self-check.ts       the app testing its own lock-down
src/server/     Node process
  transport/          JSONL framing; the Pi child process (spawn, correlate, crash)
  agent-host.ts       owns the state, supervises Pi, fans out to browsers
  web-server.ts       HTTP + WebSocket on 127.0.0.1, Host/Origin/token checks; image upload and serving
  blob-store.ts       image bytes, in memory, by content hash
  folder-store.ts     which folders were added to which session (one JSON file in Pi Desk's settings folder)
  pi-launch.ts        how Pi is started (flags, tool allowlist, environment)
  startup.ts          project-folder check, opening the browser
  session-list.ts     lists Pi's stored sessions for the project (through Pi's SDK, read-only)
  parent-link.ts      what the server tells the app that started it
  reader/             the reader's server side
    file-service.ts     reads files, inside the project only
    lsp-framing.ts      message framing of the Language Server Protocol
    code-intel.ts       client for the TypeScript language server
    file-list.ts        the project's files (git's list, or a bounded walk)
    no-network.ts       starts the language server with no network access
    reader-service.ts   answers the reader's questions
src/pi-extension/     code Pi loads into its own process
  policy.ts           what may run, what is refused, what must ask (pure)
  permission-gate.ts  applies the policy to every tool call and asks you
  folder-list.ts      the added folders, as the server writes them and the gate reads them
src/demo/             a stand-in for Pi that replays a recording (`npm run demo`)
src/client/     browser
  net/                WebSocket with reconnect; image upload
  state/              store + UI reducer (replica of the server state)
  view-model/         what a tool card says, how a diff is laid out, which text is a file link (pure)
  reader/             loads the Monaco editor, lazily
  view/               React components (Markdown.tsx draws replies; Header.tsx has the session and model menus)
scripts/        smoke test, app check, app bundle and icon builders, recording tools
  pii-check.ts        the PII check (files, staged changes, commits)
  pii/                its rules, and what it reads about this machine
  network-check.ts    watches the running app's sockets
.githooks/      pre-commit and pre-push: the local CI
test/           Vitest; fixtures are recorded real Pi output
```

## License

[MIT](LICENSE). Use it, change it and share it, for any purpose, at no cost. The dependencies keep their own
licenses (all MIT, except TypeScript, which is Apache-2.0).
