<p align="center">
  <img src="assets/pi-logo.webp" width="180" alt="Temple inspired pi symbol" />
</p>

<h1 align="center">π desk</h1>

<p align="center"><strong>An instrument for the creative programmer to stay in flow.</strong></p>

<p align="center">
  Programming is an art of creation and the best moments happen<br>
  when the distance between imagination and implementation disappears.
</p>

<p align="center">Pi Desk is a space for those moments.</p>

<p align="center">
  <a href="https://github.com/raghavan/pi-desk/releases/latest/download/Pi-Desk-mac-arm64.dmg">Download for Mac</a> <!-- pii-ok: the public repository's address -->
  &nbsp;·&nbsp; <a href="#get-pi-desk">Get Pi Desk</a>
  &nbsp;·&nbsp; <a href="#the-manual">The manual</a>
</p>

## Pi's Minimalism

[Pi](https://pi.dev) embraces a remarkably simple approach to agentic computing.

* Four default tools: `read`, `write`, `edit`, `bash`.
* A minimal system prompt.
* A model agnostic architecture.
* An extensible agent runtime.
* Persistent sessions with branching conversations.

Instead of prescribing how intelligence should work, Pi provides the primitives and allows the programmer to compose the experience.

Minimalism is not the absence of capability. It is the absence of unnecessary complexity.

## Pi Desk Is Deliberately Dumb

Pi Desk is a workspace, not an intelligence layer.<br>
It doesn't compete with Pi, and it doesn't dictate how you work.

<br>

<p align="center">
  <strong>The intelligence belongs to the model.</strong><br>
  <strong>The execution belongs to Pi.</strong><br>
  <strong>The imagination belongs to you.</strong>
</p>

<p align="center"><em>Pi Desk is just a window to observe them.</em></p>

<br>

## Core Philosophy - Flow

Every interaction must help the programmer stay in flow.<br>
If it does not, it is eliminated.

---

## Get Pi Desk

Pi Desk is a Mac app. It runs on your machine, beside your code.

### Download

For a Mac with Apple silicon (M1 or later). No Node, Git or checkout needed.

**[Download Pi Desk](https://github.com/raghavan/pi-desk/releases/latest/download/Pi-Desk-mac-arm64.dmg)** <!-- pii-ok: the public repository's address -->

1. Open `Pi-Desk-mac-arm64.dmg` and drag **Pi Desk** to **Applications**.
2. Open Pi Desk. The first time, macOS may say it cannot check the app for malicious software.
   Open **System Settings → Privacy & Security**, scroll to the message about Pi Desk, click
   **Open Anyway**, and confirm. (This step goes away once releases are signed with an Apple Developer ID.)
3. Choose **Help → Sign In to a Model Provider…**. Terminal opens and asks for the provider
   (`openai-codex` if you just press Return), then signs you in through your browser.

Then press **⌘O** to choose a project folder. Try asking Pi,
**“Where does this project start? Show me the first file I should read.”**

**Updating.** The link always gives the newest version. Download it again and drag the new Pi Desk over
the old one in Applications (choose **Replace**). Nothing you had is lost: your projects, threads and
settings live outside the app. The new version reopens the project and thread you were in, with the window
where you left it. **Pi Desk → About Pi Desk** shows which version you have.

### Build it from source

Copy this prompt into a coding agent that can run commands in Terminal on your Mac.

```text
Install and open Pi Desk on this Mac.

1. Check for macOS, Git, npm, and Node.js 24 or newer. Install any missing
   tools using the package manager already on this Mac, if available.
2. Use my existing Pi Desk checkout if you find one. Otherwise, clone
   https://github.com/raghavan/pi-desk.git into ~/Developer/pi-desk. <!-- pii-ok: the public repository's address -->
   Keep the checkout there because the launcher uses it.
3. In the checkout, run `npm install`, then `npm link`.
4. Run `npx pi auth check --provider openai-codex` in the checkout.
   If sign in is needed, give me the exact Terminal command to run there:
   `npx pi auth login openai-codex`. Wait for me, then check again.
5. Once Pi reports ready, run `pi-desk --help` to verify the launcher.
   Run `cd ~ && pi-desk` to open the app without a project folder.
   Tell me how to open my first project and how to launch Pi Desk again.
```

Prefer to run the commands yourself? See [manual setup](#run).

---

## The manual

Everything below is reference. Read what you need, when you need it.

**Working**  
[How Pi Desk sits on Pi](#how-pi-desk-sits-on-pi) · [Projects and threads](#projects-and-threads) · [The header](#the-header) · [Keys](#keys) · [The receipt line](#the-receipt-line) · [Your own checks](#your-own-checks) · [Queued messages](#queued-messages) · [Images](#images) · [Folders](#folders) · [The reader](#the-reader)

**Trust**  
[What leaves your machine](#what-leaves-your-machine) · [What the agent may do](#what-the-agent-may-do) · [What the app window may do](#what-the-app-window-may-do) · [Keeping personal data out of the repository](#keeping-personal-data-out-of-the-repository)

**Building**  
[Run](#run) · [Releases](#releases) · [Layout](#layout) · [License](#license)

## How Pi Desk sits on Pi

Pi owns the agent loop. It calls the model, runs the tools that policy allows, and returns
their results to the model. Pi Desk gives you a window onto that loop: it shows what Pi is
doing and gives you controls for permissions, memory, and context. Pi Desk has no model of its own.

### What Pi exposes, and how Pi Desk uses it

| Boundary | What Pi exposes | How Pi Desk uses it |
| --- | --- | --- |
| Human input | Pi accepts prompts and stop requests through its RPC interface. It emits events as the run progresses. | Send a prompt, follow tool activity, or press Esc to stop the run. |
| Tool execution | The `tool_call` hook runs before a tool executes. An extension can block the call and give Pi a reason. | The permission extension checks the tool and its arguments. It can allow the call, block it, or ask you to decide. |
| Memory | Pi stores conversation history in a session that can be resumed. | Each thread maps to a Pi session. Project notes and saved diagrams live in files. Pi can use `kb_search` and `kb_read` to retrieve relevant text across threads. |
| Context | The `before_agent_start` hook lets an extension supply context in a separate message. | Pi Desk supplies changes to the thread’s folders and memory location. The reader shows which file or selection will accompany your question. You can remove it before sending. |

**Example.** If the model requests `bash` with `git push`, Pi emits a tool call.
The Pi Desk extension pauses it and shows you the command. If you deny it, the
extension returns a blocked result to Pi and the command never runs. Other tools
have different rules. For example, an edit inside a writable project folder can run
without a prompt. See [permission rules](#what-the-agent-may-do).

Open **Context** with **⌘B** to inspect the active thread. It shows memory files,
linked folders, files Pi has read, and context window usage. Pi reports the total.
Pi Desk estimates the breakdown by category. A saved project note can be available
for later retrieval without taking up space in every prompt.

**Pi, Pi Desk and flow, in three minutes.** A narrated walk through one prompt: Pi's loop and its four tools,
how Pi Desk drives Pi over JSON lines, the permission gate (allow, ask or block), the three modes, ghost mode's
sandbox, and why only a command that needs your logins stops you. Then the queue, threads side by side, and the reader.

https://github.com/user-attachments/assets/8c6db22a-1f0a-4d7a-b8a8-4b51cb3d3f39

Status: **all planned phases built** — the agent (Phases 1 to 3), the Mac app (R1), the reader with navigation
(R2, R3), the reader tied to the agent (R4), and sessions and polish (R5). Images can be attached to a prompt
(added after the plan), and a conversation can start without a folder and take folders at any time. See
[PLAN.md](PLAN.md).

## Projects and threads

Pi Desk keeps your work in three layers. Each has one job.

| Layer | What it is | Where it lives |
|---|---|---|
| Project | A name and the folders (repositories) linked to it, which its threads work in. The code and `workspaces.json` call it a workspace | `permissions/workspaces.json` in Pi Desk's settings folder, which Pi's tools and sandboxed commands cannot touch |
| Thread | One conversation about one feature or question. It has its own Pi session, its own list of folders, and its own Pi process while it is open | Pi's session file, plus a line in `workspaces.json` |
| Artifacts | What a thread saved: an explainer, diagrams, problems and solutions, snapshots | `<knowledge base>/projects/<project>/work/<topic>/` |

**The sidebar** shows projects with open threads. Archiving the last one hides the project; restoring a thread brings it back. **+ Open project** starts a fresh thread every time, even if that project already has open or archived conversations. Select a thread to resume it instead. Drag its right edge to make it wider or narrower
(double-click the edge for the default width); the width is remembered. The dot in front of a thread says what its Pi is doing:
green ready, amber working or waiting for your answer (with a "needs you" badge), red crashed, hollow not
running. A thread keeps working when you look at another one. When more than four are running, the ones that
are idle and that you are not looking at are stopped; opening one again resumes its session.

**Opening a folder** (`pi-desk` in a folder, or File → Open Folder) puts it in a project named after it and
opens the most recent thread that works in that folder. Sessions Pi already had for the folder appear as
threads, so nothing from before is lost.

**A new thread** (⌘N, or the + beside a project) asks nothing. It starts in a project (the one you clicked,
else the open thread's) and opens straight in the conversation:

- It uses the folders linked to the project (the project's ⋯ menu, "Link a folder…"). The first is Pi's
  working folder; Pi may change files in all of them. A folder linked later is given to the project's
  threads that are already there too. Any of them can be made read only from the thread. Pi may still read
  files anywhere else on the computer, except where secrets are kept.
- Its title is the first line of the first thing you ask in it. Rename it from the bar at the top at any time.
- Go to another thread without having written anything, and it is gone, as if you had not started it. With something
  written and not sent it stays, and the text is there when you come back (until Pi Desk quits).

Pi Desk runs no git command that changes a repository: a thread's folders are used as they are. It never makes
or removes a worktree or a branch, and never removes a session or an artifact: "Archive" (right-click a
thread) and "Remove from Pi Desk" only take things off the list. An archived thread stays in `workspaces.json`
with its session file untouched. Find it in the Library under **Archived threads**: the search box looks in
titles, work folder names and what you wrote (not in Pi's answers), the conversation is shown read only, and
**Restore and continue** puts the thread back in the sidebar and opens it.

Right-click a thread and choose **Fork** to start a new thread from it: the new thread begins with a copy of the
conversation so far, in a session file of its own, and is listed under the thread it came from. Both use the
same folders (the files are not copied). It cannot be forked while Pi is working in it.

git is run by the server only to ask (the branch, the changed files, the list of files), with the
repository's hooks and file-system monitor switched off and with no network, because Pi can write to a
repository's `.git` folder and the server is not behind the permission gate.

**Agent-requested handoffs:** ask Pi to start a thread in another project. `list_projects` lists registered project IDs, names and folders (at most 100 projects / 40 KB); `start_thread` takes a project ID or exact unique name, title, optional message and `open` (default true). For a multi-folder project, it requires one explicit registered working folder. It asks for one-time confirmation showing the handoff before creating anything. The optional message starts the destination agent and is labeled agent-authored; no transcript, source folders, session grants or permission settings are copied. The new thread uses that one destination folder and its normal project/global permissions. Only pages still showing the source thread switch; other pages stay where they are. A startup failure returns the created thread ID and a warning rather than pretending the handoff succeeded. These tools are available in hub-backed sessions after restarting their Pi process; single-session/demo hosts do not offer them.

**The row under the message box** has the project's name on the left. Click it for the thread's folders: Pi's
working folder first (with its branch when it is a worktree), then the added folders. Pi reads and changes
files in them without asking. An added folder has a **read only** switch, which can be flipped at any time,
also while Pi is working. The last two are the knowledge base: the project's notes (always read only) and the
thread's own work folder, once they exist.

**Context** (the tab beside Conversation, ⌘B) shows what Pi is working from in the thread you are in. On the
left, the list:

- how full Pi's context window is. The total is Pi's own figure; the split (system and tools, memory files,
  conversation, files read, other tool results) is an estimate from text length and is labelled as one;
- the memory files Pi reads by itself in that folder (`AGENTS.md` or `CLAUDE.md` in the folder and above it,
  and in Pi's settings), and the project notes in the knowledge base that Pi may read;
- the folders in play, with branch and number of changed files.

Beside it, whichever line you click, opened. A memory file is shown as its text. A part of the context is
shown as what it is made of: the longest messages, the files read, each tool's results, the largest first. A
folder is shown as where it is, what Pi may do there, its branch and the files changed since the last commit;
the thread's own work folder also lists what was saved in it, and is where its place in the knowledge base is
changed. What the thread has saved is otherwise in the artifacts panel (⌘J), beside the conversation: the
lead video as one large card, and the rest of the artifacts under it. The lead video is the newest video the
thread has saved, judged by file time with no model asked: the explainer (played scene by scene with captions)
when it is newest, else a plain video file. A thread with no video has no large card.

**Artifacts.** Pi Desk has no model, so artifacts come from Pi: ask in the message box for an explainer, a
diagram or a summary, and Pi writes it to the thread's folder in the knowledge base. It appears in the
artifacts panel as it is saved. Snapshots that an earlier version saved in a thread's folder are still listed
and shown; Pi Desk writes no new ones.

A thread's place in the knowledge base is named after its title if you gave it one. A title Pi Desk made up
from your first message is part of the conversation, so such a thread is filed as `thread-<date>-<id>`. A new thread is never
given a work folder that already exists: it gets the next free name (`offline-sync-2`).

**The explainer** is a `script.json` of scenes and lines, with one SVG picture per scene. The player shows each
line as a caption. "Build narration" speaks the lines with Kokoro (voice `am_fenrir`) on this Mac and plays the
sound with the captions. It needs a Python that has the `kokoro` package: put its path in
`permissions/settings.json` in Pi Desk's settings folder as `"kokoroPython"`, or in `PI_DESK_KOKORO_PYTHON`. The Python process runs with the network switched off by macOS.
If Kokoro cannot run, the build fails and says why; no other voice is used.

**The artifacts panel** (⌘J) lists artifacts under what they hold, always in this order, the most recently
changed first within each:

| Heading | What is under it |
|---|---|
| Video | An explainer (with or without a finished video beside its script), `.mp4` |
| Audio | `.wav`, `.m4a`, `.mp3` |
| Images and diagrams | `.svg`, `.png`, `.jpg`, `.gif`, `.webp`, and a diagram written as text (`.mmd`) |
| Web pages | `.html` |
| Documents | `.md` (notes, specs, snapshots, problems and solutions), `.txt` |
| Code | `.js`, `.ts`, `.tsx`, `.css`, `.py`, `.sh`, `.go`, `.rs`, `.java`, `.kt`, `.swift`, `.rb`, `.c`, `.h`, `.cpp`, `.sql` |
| Data | `.json`, `.yaml`, `.toml`, `.csv`, `.tsv`, `.xml` |

The type comes from the file's extension; a file of any other kind is not listed. The **Library** (the button under "+ Open project" in the
sidebar, ⇧⌘B) shows what every thread saved, as a list beside the entry chosen in it (↑ and ↓ move through the
list). Each row gives the title, a line on what the file is, the thread that made it, the file's name and its
age. That line is read from the file itself, never written by a model: a document's first paragraph, a script's
docstring or opening comment, a table's columns and rows, a JSON or YAML file's keys, a page's description. A
file that says nothing of itself gets none. Pictures are shown as a grid. The entry chosen is shown in full on
the right: a document as text, a page as the page, a video or a sound file playing in place. A video's row shows
a frame of it, taken a third of the way in; an explainer's row shows a frame of its finished video, or its first
scene's picture when there is no video yet. In a folder the explainer-video skill made (it holds `beats.json`),
only the videos and notes are listed, not the files they were made from.

**The artifacts panel** (⌘J) is a column beside the conversation; drag its left edge to resize it. Close it
with × or ⌘J and a small tab with the count stays on the window's edge. Open or closed, it stays that way when
you change threads, until you open or close it again; a new artifact puts a dot on its icon. An explainer's
own pictures, spoken lines and finished video belong to the explainer and are not listed apart from it. The folder is
`PI_DESK_KB_DIR` if set, else `~/llm-knowledge` if it exists, else `knowledge` in Pi Desk's settings folder.
It is an ordinary folder on this Mac; Pi Desk sends none of it anywhere. `traces/` folders and hidden files are
never listed or shown.

**Looking things up in it.** A thread writes in its own work folder and may read its project's notes. For the
rest of the knowledge base Pi has two tools, which only read:

| Tool | What it does |
|---|---|
| `kb_search` | Finds the text files that contain every word of a query, across all projects or in one. With no query it lists the projects, one line about each |
| `kb_read` | Reads one of those files, or lists a folder's files |

Pi is told the names of the projects when a thread starts, so it knows what is there to ask about. Neither
tool asks you first: they open nothing outside `projects/`, and never a `traces/` folder, a hidden file, a
link that leads elsewhere, or `projects/conversations/` (threads that belong to no project stay closed to each
other). This does not depend on "Read anywhere".

⌘1 to ⌘9 open the threads in the sidebar from
the top.

**Limits.**

- A read-only folder is closed to the `write` and `edit` tools. A shell command is not confined by it: when
  Pi asks before every command you see each one; in Auto and Approve all a command may write to any local file.
- What a new thread starts with (when Pi asks, and ghost mode) is kept per working folder, so a thread
  in a worktree starts with Ask and ghost mode, not with what was chosen for the repository.
- Go to definition works in the thread's working folder, not in its added folders.
- "References" finds callers across the project when the project has a `tsconfig.json`. Without one the
  language server knows only the files it has been shown, and lists the callers in those.
- The artifacts panel (⌘J) lists the artifacts of the thread you are in. The Library (⇧⌘B) shows every
  work folder of every project.
- Two Pi Desk windows share the list of threads. A thread is open in one of them at a time: the other window
  refuses to open, archive or delete it and says where it is. The list itself is saved without a lock, so two
  windows saving in the same instant can lose one change.
- The project's notes folder is given to Pi to read, except its `traces/` folders: neither Pi's file tools nor
  the page's reader open them. Because of that, a `grep` or `find` over the whole notes folder is refused when
  it holds a `traces/` folder; Pi is told to search the folders beside it one at a time.
- A thread takes at most 14 added folders (16 with its two places in the knowledge base).
- The knowledge base cannot be opened as a project or linked to one as a folder: a thread is given its own part
  of it as its memory.
- "New session" and "switch session" do not exist inside a thread: a thread is its session. Start a new thread.
- `--demo` and `--ephemeral` run one conversation with no sidebar, as before.

## The header

The bar at the top holds only what you are working on:

| Part | What it does |
|---|---|
| Thread title | Click to rename the thread. (With `--demo` or `--ephemeral` there are no threads: the title lists the project's sessions) |
| Conversation / Context | What the main area shows |
| Status | `working`, `needs your answer`, or what went wrong. Nothing is shown when Pi is ready |

The settings of a conversation are in a row under the message box:

| Part | What it does |
|---|---|
| Folder chips | The folders Pi works in, always shown under the message box: a filled dot where Pi may change files, a half one where it may only read. Click them for the folders panel: make one read only, remove it, or turn on "Read anywhere". **+ folder** adds another. See [Projects and threads](#projects-and-threads) |
| Mode chip (`ask`, `auto`, `approve all`) | When Pi asks before a command, in this thread. Click to change it. Amber when nothing waits for you. See [What the agent may do](#what-the-agent-may-do) |
| Ghost icon (ghost mode) | Coloured: commands run without your logins, so they can fetch but not publish. Click to switch it off or on for this thread. See [Ghost mode](#ghost-mode) |
| `84% full` | Shown only once the model's context window is 80% full. Hover for the breakdown |
| Model name | Click to choose another model and how much it thinks. The foot of the panel says how full the context is and the tokens used this session |

A model or thinking level chosen here applies to the session. It does not change your Pi defaults.
In the same panel, hover a model (in the short list or in search results) and click **make default**: every new
thread starts on it. The default keeps its **default** tag; click the tag to go back to Pi's own default. It is
kept as `"defaultModel"` in `permissions/settings.json` in Pi Desk's settings folder, where Pi cannot change it;
`PI_DESK_DEFAULT_MODEL=provider/id` overrides it. Threads already started keep their model.
Sessions and the model cannot be changed while Pi is working. Sessions are stored where Pi keeps them.

## Keys

| Key | Does |
|---|---|
| Enter, ⇧Enter | Send; new line. While Pi works, both queue the message |
| ⌥Enter | New line, also while Pi works |
| Esc | Stop the run |
| ⌘↵, ⌘D | Answer a permission question: allow, deny |
| ⌘N | New thread |
| ⌘1 to ⌘9 | Open a thread in the sidebar, counted from the top |
| ⌘B | Show and hide the context view |
| ⇧⌘S | Dock and hide the sidebar. Hidden, it shows while the pointer is at the left edge of the window |
| ⌘P | Open a file by name |
| ⌘\ | Hide and show the reader |
| ⇧⌘R | Restart Pi Desk (View menu): it opens again on the same thread, on the code now in the folder |

Pi's replies are drawn as Markdown: headings, lists, code blocks, tables. A file name in a reply opens in the reader.

## The receipt line

When Pi has finished in a thread that changed files, a line on top of the message box says how far the work got:
changed, checked, merged, and the one thing left. Click it for what it was read from: the files, the command that
checked them, the branch. It comes from what Pi's tools did and from git, never from what Pi says about it.

- **Checked** is the last test, build or lint after the last edit. A command that hides the check's result
  (`npm test; echo done`), or may have skipped it (`test -d dist || npm run build`), is shown as not recorded. Pi Desk runs checks with the shell's `pipefail`, so
  `npm test | tail` counts as failed when the tests fail.
- **Merged** means every file is committed and got into the branch checked out in the repository's main folder after
  Pi changed it. Work in a worktree is found by the files Pi edited there. When git cannot say (the work is stashed,
  ignored, or on another branch), the step is left out.
- **Running** is there only for work on Pi Desk itself: whether this Pi Desk was started after the merge.
- Files changed by a command, and not by Pi's edit and write tools, are not counted.

**Try** runs the work before it is merged. The button is there when the work is checked, not merged yet, and its
`package.json` has a `try` script; pressing it runs `npm run try` in that checkout, as if you had typed it in Terminal.
It is not in the sandbox Pi's commands run in, so press it for work you would run yourself. Press it again to start
afresh; what it started ends when Pi Desk quits. Pi Desk's own `try` script opens a second Pi Desk window from that
checkout, with a small project to try things on and none of your threads, settings or notes in it.

## Your own checks

Put a small program in the `permissions/checks` folder of Pi Desk's settings folder and make it executable. When Pi
changed files and is about to answer, each program there runs with those files as its arguments:

- it exits with 0: fine;
- it exits with 1: what it printed goes back to Pi, which fixes it before it answers;
- anything else, a crash, or more than 10 seconds: the check is broken. You are told, and Pi is not held up.

A rule you would otherwise repeat in every prompt ("pages are dark only") becomes something Pi cannot forget. Pi goes
back at most twice in a prompt; what is still wrong then is shown to you. Pi cannot change the checks, and they run
without your logins. A file that a command changed, and not Pi's edit and write tools, is not looked at.

## Queued messages

You can keep writing while Pi works. A message sent then waits above the message box, and up to three can wait in
a conversation. Each is sent in turn when Pi finishes a run on its own, also while you look at another thread. Take
one out with its ×, or press **Send now** to give it to Pi in the middle of its run: Pi reads it when the step it is
on ends, and goes on working. After Stop, or a run that ends in an error, the queue is paused: choose **Send next**, or send
something else, and it goes on when that run ends well. The queue is kept while Pi Desk runs, not on disk.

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
| Open the app from the Dock or Finder, or run `pi-desk` in your home folder | A conversation opens at once. It asks for no folder |
| Run `pi-desk` inside a project | The conversation has that project as its folder, as before |
| **File → Add Folder to Conversation… (⇧⌘O)** or **+ folder** beside the folder chips under the message box | The Mac's folder dialog opens. The folder you choose is added to the thread, read and write |
| Pi needs a file in a folder the thread does not have | Pi Desk asks to allow the folder, naming it and the file. **Allow folder** adds it and the same call goes on; for a read, **Allow reading only** adds it read only; **Deny** refuses it, and Pi may ask again by trying the call again |
| Click the folder chips under the message box, or an added folder under *Folders used by this thread* | Make it read only or let Pi change files again, and remove it from the thread (nothing in it is deleted) |
| In a conversation with no working folder, press the × on a folder under the message box | The folder is removed |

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

Which folders belong to which thread is kept with the list of threads, in `~/Library/Application Support/Pi Desk/workspaces.json`.
Conversations without a project live in `conversations/` beside it; that folder is Pi's working folder for them
and stays empty.

## What leaves your machine

**The app sends nothing about you, or about how you use it, to anyone.** There is no telemetry, no analytics, no
crash reporting, no update check and no feedback channel, and the app has no server of its own to send them to.

One thing uses the network, and only when you send a prompt: **Pi's request to the model provider you signed in
to.** It carries your prompt, any images you attached, the conversation so far, and whatever files and command
output the agent read on the way. Pi may also contact that provider to renew your sign-in. What the provider keeps is a matter between you
and them; this app cannot see or change it.

If you set up [web search](#searching-the-web), Pi's `web_search` tool sends each query it makes to Brave
Search (`api.search.brave.com`), with your key. Nothing else goes with it.

Commands can use the network too (`npm install`, `curl`). In Ask you are shown each command before it runs; in
Auto and Approve all you are not. With [ghost mode](#ghost-mode) on, a command runs without your
logins, so it can fetch but cannot publish as you; it can still send what it can read to a server that asks for
no login.

In Auto, each command Pi wants to run is sent, with the last message you typed and the folder's path, to the
**decision model** Pi can reach (see [When Pi asks](#when-pi-asks-ask-auto-approve-all)), through the provider
you have a key for. Nothing is sent in Ask or Approve all.

| Part of the app | What stops it reaching the network | How that is checked |
|---|---|---|
| The window (Electron) | Every request to anything but the app's own local server is cancelled, in every browser session. Host names cannot be looked up. Anything addressed by number is sent to a proxy that does not exist. Crash reporting is off and there is no updater. | The app's self-check tries each of these from the inside (`npm run app:check`) |
| The local server | It has no code that connects to anything. It listens on `127.0.0.1` only. | A test lists every network call in the app's own source and fails if one is added (`npm test`) |
| The TypeScript language server | It runs inside macOS's sandbox with all network access denied by the kernel, and is told not to download type packages. | A test starts a program in that sandbox and watches a connection be refused |
| Pi | It is started with its own start-up requests off (`PI_OFFLINE`: no version check, no model list refresh), with the extensions in `~/.pi/agent/extensions` and the MCP servers in `~/.pi/agent/mcp.json` loaded as in the terminal: they open whatever connections they open. Pi's terminal command for uploading a session is not available through this app. | Watched: idle, it opens no connection. During one prompt it opened one, to an address of `chatgpt.com` |
| Logs | One file on this machine, `~/Library/Logs/Pi Desk/server.log`. It is never sent anywhere. | — |

`npm run check:network` starts the app, lets it open a file, start the language server and switch projects, and
lists the sockets of every process it started, ten times a second. It passes only if every one was to this machine.

Outside the app's control: macOS may contact Apple when any app is first opened; installing (`npm install`)
downloads the dependencies; `npm run smoke` deliberately makes model calls.

### Searching the web

Pi Desk can give Pi a `web_search` tool that uses the [Brave Search API](https://brave.com/search/api/). It is a
tool of Pi Desk's own extension, not an MCP server and not a shell command, so it needs no question per search and
the key never reaches the conversation or a command's environment.

1. Keep the key in a secrets file of `KEY=value` lines (one you may already keep for other keys), as
   `BRAVE_SEARCH_API_KEY=<key>`. Make it readable by you only (`chmod 600`).
2. Name that file in `permissions/settings.json` in Pi Desk's settings folder, as `"secretsFile"` (an absolute
   path, or one starting with `~/`), or in `PI_DESK_SECRETS_FILE`.
3. Start a new thread, or restart the agent. Pi now has `web_search`.

Only the file's path is passed to Pi; the tool reads the key from it at each search, so a key changed later works
at once. A file named `.secrets.env` or `.env` stays closed to "Read anywhere". Searches run without asking: the
query, which Pi is told never to fill with secrets or private text, is shown in the transcript.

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
| `write`, `edit` | Run without asking, inside the project folder only. The card shows the change. A folder added as read only is refused |
| `bash` | By the thread's mode: **Ask** shows you the whole command first, **Auto** asks a decision model first and you only when it is not sure, **Approve all** runs it. See [When Pi asks](#when-pi-asks-ask-auto-approve-all) |
| `kb_search`, `kb_read` | Run without asking. They read text files of the knowledge base's projects and nothing else |
| `web_search` | Runs without asking. Sends its query, and nothing else, to Brave Search. Offered only when you configured a key (see [Searching the web](#searching-the-web)) |
| A file tool on a path outside the thread's folders | You are asked whether to add the folder it is in (its repository, else the deepest folder that exists). Never offered, and blocked without asking: your home folder or a folder holding it, places that hold keys and logins, Pi Desk's own settings, the knowledge base |
| A tool of one of Pi's extensions or MCP servers (e.g. `mcp__things__get_today`) | Like a command, by the thread's mode: **Ask** and **Auto** show you its name and arguments first (Auto's decision model judges shell commands only, so it asks you), **Approve all** runs it. With read-only internet on it is asked about in every mode: it runs inside Pi, outside the sandbox, with your logins |

A question has two answers, **Allow** (⌘↵) and **Deny** (⌘D), and the answer is for the call it shows. Nothing
is remembered: there is no "for the session", no "always", and no list of allowed commands to look after.

Pi Desk's own `git` calls (the file list, the branch, changed files) run with the repository's hooks,
filters and helper programs switched off, and on a Mac inside a sandbox with no network and no writing, so a
repository cannot make Pi Desk run a program by naming one in its configuration. A side effect: in a Git LFS
repository a file whose time changed may be shown as changed when its content did not.

A shell command cannot be confined to the project folder, and nothing in Pi Desk reads a command to decide
whether it is safe. In Ask you see each one: read it before allowing it.

Pi's extensions (`~/.pi/agent/extensions`) and MCP servers (`~/.pi/agent/mcp.json`) load in Pi Desk as in the
terminal; that is where a model like `router/auto` comes from. Only the tool calls they offer the model pass the
gate: an extension's own code runs inside Pi with your rights, so install only extensions you trust.

### Read anywhere

Off by default. Switch it on in the project's panel under the message box, once for every project and thread.

| | Off | On |
|---|---|---|
| Reading inside the thread's folders | no question | no question |
| Reading anywhere else on this Mac (`read`, `ls`, `grep`, `find`) | refused | no question; the card says "Outside this thread's folders" |
| Changing a file outside the thread's folders | refused | refused |

The thread's folders stay what they are for everything else: where Pi works, what it is told about, and the
only places it may change.

What stays closed with it on:

- Places that hold keys and logins: `~/.ssh`, `~/.aws`, `~/.gnupg`, the keychains, browser profiles, Mail and
  Messages, `~/.netrc`, `~/.npmrc`, Pi's own login file, and more (`src/pi-extension/secrets.ts`).
- Files whose name says "secret" wherever they are: `.env` and `.env.*` (not `.env.example`), `*.pem`, `*.key`,
  `id_rsa`, `credentials.json`, `secrets.yaml`, and the like.
- Pi Desk's own settings.
- A `grep` or `find` of a folder that has such a place inside it (your home folder, `/`): search a folder
  inside it instead. `ls` of it is allowed, since it shows names only.

Limits: the list goes by names. A secret in a file called `notes.txt` is read like any other file. What Pi
reads is sent to the model as part of the conversation. A shell command is not judged by this rule: in Ask
you see each one; with ghost mode on it cannot read the places in the first bullet above, and can read
any other file.

The reader opens the same files Pi may read, so a file Pi read elsewhere can be clicked and looked at.

### When Pi asks: Ask, Auto, Approve all

The chip beside the folders, under the message box. It is the thread's own: another thread of the same project
keeps its own, and a change counts from Pi's next command, also in the middle of a run.

| Mode | What happens to a command |
|---|---|
| **Ask** | Waits for your answer, every time. How a thread starts, unless the defaults below say otherwise |
| **Auto** | A decision model is asked one yes-or-no question: is this command an ordinary step of what you asked for? A sure yes runs it, and the card says "Auto allowed this". Anything else (a no, a doubt, an error, a slow answer) waits for you, and the question says Auto was not sure |
| **Approve all** | Runs. Nothing waits for you, and the chip is amber |

Reading and changing files in the thread's folders is never asked about, and a file tool never leaves them, in
any mode.

**Defaults, for every project or for one.** What a thread starts with is set by hand, in
`~/Library/Application Support/Pi Desk/permissions/permissions.json` (Pi cannot write there):

```json
{
 "every":    { "mode": "all", "readOnly": true },
 "projects": { "/Users/you/projects/site": { "mode": "ask" } }
}
```

`mode` is `"ask"`, `"auto"` or `"all"`; `readOnly` is ghost mode. A thread takes the first that says something:
its own choice (the chips), its project's entry (keyed by the folder's real path), `every`, then Ask with ghost
mode on. So `every` covers projects added later too. Leave the file's other fields as they are; the chips keep
what you wrote. A thread that chose with the chips keeps its choice: delete its entry under `threads` to make it
follow the defaults. The gate reads the file before every command, so a change counts from Pi's next command.
A mistake in the file (a mode it does not know, broken JSON) is no choice: Ask, with ghost mode on.

**Auto needs a decision model.** Pi Desk has no model of its own: the question goes through Pi to a decision
model (TypeSafe's Jev, Cloudflare's Clef, OpenAI's GPT-6 Luna through the Decisions API, a local one on
llama.cpp, and others; Pi's documentation lists them under "decision models"). Pi must be able to reach one,
which means a key or login for a provider that has one. With none, Auto cannot be chosen, and a thread that had
it asks about every command. `PI_DESK_JUDGE_MODEL=provider/id` names the one to use; otherwise it is the first
Pi can reach. The panel says which one is asked.

What Auto judges against is the last message you typed, not the model's plan. What it is not: a wall. A
decision model can be talked into a yes by text Pi read, like any model. It spares you questions; read-only
internet is what keeps a command from acting as you.

### Ghost mode

The second chip. On (a filled dot) is how every thread starts. Mac only: elsewhere the chip is off and cannot be
switched on, and commands run with your logins.

The idea: almost every write on the internet needs a login (`git push`, `npm publish`, `gh`, a cloud CLI). So a
command that cannot reach your logins can fetch, and cannot publish. Nothing reads the command or its traffic;
macOS's sandbox keeps the logins out of reach.

| With it on, a command | |
|---|---|
| Uses the internet | Yes: `npm install`, `git clone` of a public repository, `curl` |
| Reads where keys and logins are kept (`~/.ssh`, the keychains, `~/.netrc`, `~/.npmrc`, the `gh` and cloud CLI settings, browser profiles; the list is in `src/pi-extension/secrets.ts`) | No |
| Asks the keychain, or the SSH or GPG agent, for a login | No |
| Finds API keys and tokens in its environment | No |
| Opens another app, sends it an Apple event, or starts a background job | No |
| Writes shell profiles, LaunchAgents, `~/.ssh`, git's global settings, Pi Desk's settings | No |

A command that needs a login fails, as it would on a machine where you never signed in. Pi is told why, and may
run it again with `PI_DESK_LOGINS=1` in front. That is a question for you in every mode, Approve all included:
**Allow with my logins** runs that one command as you. The mode says when Pi asks about commands inside the
boundary; it does not open the boundary.

**What it does not protect.** Read this before relying on it.

- **Sending things out.** A command can still upload a file to a server that asks for no login. Only your
  logins are kept from it, not the internet.
- **Your files.** A command you are not asked about (Auto, Approve all) can change or delete anything your
  account can, anywhere on this Mac, except the few places in the table.
- **Logins it does not know.** The list goes by places. A token in a project's own `.env`, or in a file
  called `notes.txt`, is read like any other file. Private downloads (a private repository, a private
  registry) need a login too, so they ask.
- **Things that run later.** A file written now can be run afterwards by something outside the sandbox: a git
  hook when you push, a package script.
- **A command written to get out.** The sandbox closes the known ways to a login. There may be others.

The settings are in `permissions/permissions.json` in Pi Desk's settings folder
(`~/Library/Application Support/Pi Desk`); no tool of Pi's may write to that `permissions` folder.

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
- It reopens the thread you had open last. `pi-desk --new` starts a new one instead.
- **File → Open Folder… (⌘O)** and **File → Open Recent** switch the window to another project.
- Each `pi-desk` starts its own app instance, so several projects can be open side by side.
- `pi-desk --browser` runs the server in the terminal and uses a browser tab instead of the app. The link it
  prints signs in one browser, once: opened a second time elsewhere it is refused, and a new link needs a restart.
  `pi-desk --demo` plays the recording. `pi-desk --help` lists the options.
- The first run builds `dist/mac/Pi Desk.app` (a copy of Electron with our name and icon, pointing at this folder).
  You can also start it from Finder or keep it in the Dock: it then reopens the project and thread you had open
  when you last quit it (or a conversation without a folder). Started that way, it asks your login shell for its
  `PATH`, so the commands Pi runs find the same tools they would in Terminal.
- **View → Restart Pi Desk (⇧⌘R)** quits and opens again on the thread you were on. Run from this folder, every
  start first runs `npm install` if `package-lock.json` changed and rebuilds the UI if `src/client`, `src/shared` or
  `vite.config.ts` changed, so after work is merged into the branch checked out here, one restart runs it.
  A run in progress is stopped.
- The server's log is at `~/Library/Logs/Pi Desk/server.log` (Help → Show Server Log in Finder).
- `npm link` makes the command point at this folder, so the folder must stay where it is. Remove the command with
  `npm unlink -g pi-desk`.

### Releases

`npm run app:release` builds the app that people download, in `dist/release/`. Unlike `dist/mac/Pi Desk.app`,
it carries its own code: our `src/`, the built UI, and only the packages the server and Pi load at run time.
`npm run app:check -- --release` copies it out of the repository and runs the self-check on it, the way the
Dock would start it.

Publishing is automatic. Every push to `main`, including a merged pull request, runs the
[release workflow](.github/workflows/release.yml). It tests, builds and checks the app, then publishes it
as the next version, tagged `v<version>` and marked **Latest**. The file is always named
`Pi-Desk-mac-arm64.dmg`, so the download link at the top always gives the newest build that passed.
A push whose tests fail publishes nothing, and the link keeps giving the build before it. Neither does a
push that only changes documentation (Markdown files, the README's artwork) or the workflow itself.

- **Shipping.** Work happens on the private `dev` branch (each thread on its own `thread/<name>` branch,
  merged into `dev` once approved); neither is ever pushed. `npm run ship` publishes `dev` as committed:
  it runs the type check and tests in a fresh checkout of it (under `.worktrees/`, removed afterwards),
  then pushes one commit to `main` whose files are exactly `dev`'s, so the public history shows one commit
  per ship, not how the work went. Its message is made for it and unique, e.g.
  `Update 2026-12-15 #2: src/client, test`. Nothing new on `dev` is not an error. If `main` gained something
  `dev` lacks (a merged pull request), ship asks you to `git merge origin/main` into `dev` first. The
  maintainer's Mac runs it on a schedule; it can also be run by hand from any folder of the repository.
  The hooks refuse any move of local `main` that ship did not make (a commit, merge, reset, `branch -f`,
  cherry-pick), pushes of `dev` and `thread/*`, and any push to `main` not made by ship.
- **Threads.** `npm run thread <name>` starts a thread's own checkout: a worktree in `.worktrees/<name>` on a
  new branch `thread/<name>` from `dev`, with `node_modules` linked in. A fork keeps its parent's worktree.
  `dev` gets work by merges only: the pre-commit hook refuses any other commit on it, unless it concludes a
  merge or `PI_DESK_DEV_COMMIT=1` is set. `node scripts/thread-check.ts` lists what has not reached `dev`: a
  `thread/*` branch with commits `dev` lacks, and a checkout with uncommitted changes, each left alone for a
  day. The maintainer's daily release check runs it with `--log`, so leftovers become to-dos; archiving a
  thread loses nothing, and what it left behind is reported.
- **Versions** go up by themselves, one patch at a time: after 3.1.5 comes 3.1.6
  ([scripts/next-version.ts](scripts/next-version.ts)). The version is stamped into the app when it is built;
  nothing is committed back. To start a new line, run `npm version minor` (or `major`): the next build is
  exactly that version, and the ones after it count up from there.
- **Where it builds.** On the maintainer's Mac, through a self-hosted GitHub runner, so a build waits while
  that Mac is asleep. The repository is public, so no workflow that uses this runner may be started by a
  pull request; the workflow file says why.
- **Signing.** Releases are signed ad hoc for now, which is why macOS asks people to confirm the app once.
  With an Apple Developer ID certificate in the runner Mac's keychain and the secrets the workflow lists,
  they are signed and notarized instead.

What survives a new version: everything Pi Desk keeps is outside the app bundle. Threads, projects and
folders are in `~/Library/Application Support/Pi Desk`. That includes `app-state.json`, which records the
open project and the window's place, and `ui-prefs.json`, which holds the sidebar width and the artifacts
panel. Pi's sessions and sign-in are in `~/.pi`. Keep the app's name unchanged, because the data folder is
named after it. Keep its bundle identifier unchanged too, because macOS ties the permissions people grant to it:
`io.github.raghavan.pi-desk`. <!-- pii-ok: named after the public repository -->

### What the app window may do

The window is a browser that shows our own local server and nothing else. It has no Node or Electron access,
cannot open other windows or leave our server, is refused every device permission, and the browser side of the
app cannot look up any host name. `npm run app:check` starts the app hidden and tries each of these.

A web link (`http` or `https`) you click in a reply opens in your own browser, not in the window.

The commands below are for working on Pi Desk itself and must be run from this folder.

| Command | What it does |
|---|---|
| `npm start -- [--project <dir>] [--port <n>] [--ephemeral] [--open]` | Build the UI and run the server (what `pi-desk` does, without opening the browser) |
| `npm run dev -- [same flags]` | Same, with hot reload of the UI |
| `npm run demo` | Replay a recording with permission questions, an edit, a long command, failures and a write: no model, no tools run |
| `npm test` | Unit and integration tests (offline, no model calls) |
| `npm run typecheck` | TypeScript check |
| `npm run smoke` | End-to-end check against the real Pi and model (a handful of small model calls). `SMOKE_MODEL=provider/id npm run smoke` uses another model, for when the usual one is out of quota |
| `npm run app:check` | Start the Mac app hidden and check its lock-down from the inside (`-- --bundle` checks the built app) |
| `npm run app:build` | Rebuild `dist/mac/Pi Desk.app` (needed after an Electron upgrade or moving this folder) |

## Keeping personal data out of the repository

This repository is private and may be made public later, so nothing personal or machine-specific is allowed
into it. Two git hooks (in `.githooks/`, switched on by `npm install`) enforce that on this machine:

| When | What is checked |
|---|---|
| Every commit | The staged files: contents and file names. On `dev`, that the commit concludes a merge (see Threads) |
| Every push | That it is allowed: never `dev` or `thread/*`, and `main` only from `npm run ship`. Then every commit being pushed: the lines it adds, its message, and the author and committer email. Then the type check and the tests (`PI_DESK_SKIP_TESTS=1 git push` skips those two only) |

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
  hub.ts              workspaces, threads, artifacts, the explainer script: types and small pure helpers
  viewing.ts          the "what you are viewing" header of a prompt: writing and reading it
  state/              AppState, actions, and the reducer
bin/pi-desk.js  the `pi-desk` command: checks, builds what is stale, opens the app (or the server with --browser)
src/app/        the Mac app (Electron main process)
  main.ts             window, menu, project switching, lifecycle
  guards.ts           the lock-down rules, as plain functions
  server-process.ts   starts the server as a child process and waits for "ready"
  recents.ts          the Open Recent list
  app-state.ts        the project and window place to come back to after a quit or an update
  shell-path.ts       the login shell's PATH, for an app opened from the Dock
  dev-refresh.ts      run from the repository: install changed packages, rebuild a stale UI at start; restart arguments
  sign-in.ts          Help → Sign In to a Model Provider (Pi's own sign-in, in Terminal)
  image-picker.ts     makes the attach button open the Mac file dialog at the Desktop
  self-check.ts       the app testing its own lock-down
src/server/     Node process
  transport/          JSONL framing; the Pi child process (spawn, correlate, crash)
  agent-host.ts       one conversation: owns its state, supervises its Pi, fans out to browsers
  thread-hub.ts       workspaces and threads: one agent host per open thread, started and stopped as needed
  workspace-store.ts  workspaces and threads between runs (one JSON file in Pi Desk's settings folder)
  worktrees.ts        the git questions Pi Desk asks (branch, changed files), all read-only
  knowledge.ts        the knowledge base: where artifacts go, how they are listed, what the page may be sent
  overview.ts         a thread's memory files and the estimate of where its context went
  narration.ts        speaks an explainer's lines with Kokoro, offline (explainer/kokoro_tts.py)
  web-server.ts       HTTP + WebSocket on 127.0.0.1, Host/Origin/token checks; image upload and serving
  blob-store.ts       image bytes, in memory, by content hash
  ui-prefs.ts         the page's view settings (sidebar width, …), kept in a file so they outlive the app
  folder-store.ts     folders added to a session before threads existed; read once when the session becomes a thread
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
  permission-settings.ts  each thread's mode and "ghost mode", and what a project's new threads start with, on disk
  judge.ts            "auto" mode's question to a decision model, through Pi
  sandbox.ts          the macOS sandbox profile that keeps your logins from a command
  bash-tool.ts        Pi's `bash`, run the way the gate decided: as usual, or inside the sandbox
  kb-tools.ts         `kb_search` and `kb_read`: looking things up in the knowledge base, read only
  web-search.ts       `web_search`: the Brave Search API, when a secrets file holds a key
src/demo/             a stand-in for Pi that replays a recording (`npm run demo`)
src/client/     browser
  net/                WebSocket with reconnect; image upload
  state/              store + UI reducer (replica of the server state)
  view-model/         what a tool card says, how a diff is laid out, which text is a file link (pure)
  reader/             loads the Monaco editor, lazily
  view/               React components (Markdown.tsx draws replies; Header.tsx has the session and model menus, where the default model for new threads is set too; the model menu pins Auto and the newest Opus, OpenAI and Kimi models and finds the rest by search)
scripts/        smoke test, app check, app bundle, release (make-release.ts, next-version.ts, ship.ts, git-guard.ts), thread worktrees (thread.ts, thread-check.ts) and icon builders, recording tools
  pii-check.ts        the PII check (files, staged changes, commits)
  pii/                its rules, and what it reads about this machine
  network-check.ts    watches the running app's sockets
.githooks/      pre-commit, pre-merge-commit, reference-transaction and pre-push: the local CI and the branch guard
test/           Vitest; fixtures are recorded real Pi output
```

## License

[MIT](LICENSE). Use it, change it and share it, for any purpose, at no cost. The dependencies keep their own
licenses (all MIT, except TypeScript, which is Apache-2.0).

---

<p align="center"><em>Made for the joy of programming.</em></p>
