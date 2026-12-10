# PLAN — "Pi Desk": a local Claude-Code-style web UI on top of Pi

Status: **Phases 1 to 3 built (sections 9 to 11). Section 12 (Mac app with a code reader) approved; R1 to R5 built — see sections 13 to 16. Nothing in the plan is left unbuilt. Sections 17 (image attachments), 18 (folders at any time), 19 (auto-approve local) and 20 (workspaces and threads) were asked for and built afterwards.**

## 0. What I found (facts from the installed docs, not memory)

| Item | Finding |
|---|---|
| Package | `@earendil-works/pi-coding-agent@1.7.0` (published 2026-11-27). `@mariozechner/pi-coding-agent` is **deprecated** and points here. The unscoped `pi-coding-agent` on npm is a placeholder. |
| Installed | Locally in this folder, pinned exact (`--save-exact`). `npx pi --version` → `1.7.0`. No global install. |
| Docs read | `how-pi-works`, `rpc`, `rpc-commands`, `rpc-extension-ui`, `json` (event stream), `sdk`, `extensions` (events, `tool_call`, locations), `sessions`, `security`, `providers`, `cli`, plus the `.d.ts` for `AgentSessionEvent`, `EditToolDetails`, `BashToolDetails`, `SessionManager`, `RpcClient`. |
| Auth | ChatGPT subscription = provider **`openai-codex`**. `pi auth check --provider openai-codex --no-refresh` → **`ready`** (checked without printing any credential). If it ever says `not_ready`, you run: `npx pi auth login openai-codex`. I never touch `~/.pi/agent/auth.json`. |
| Telemetry | `@earendil-works/pi-telemetry` is a contracts-only package with a no-op context and **no exporter**. `enableAnalytics` defaults to `false`. The only automatic network calls are version/model-catalog checks to pi.dev; we launch Pi with `PI_OFFLINE=1` to disable those. Model inference is the only outbound traffic. |
| Sessions | JSONL files under `~/.pi/agent/sessions/`, grouped by cwd. We never move or copy them. |

## 1. SDK vs RPC — recommendation: **RPC (child process), with SDK used read-only for session listing**

| | SDK (in-process `createAgentSession`) | RPC (`pi --mode rpc` child process) |
|---|---|---|
| Crash isolation | A provider/extension bug or OOM takes down the web server. | Pi dies alone; server detects `exit`, marks the UI "agent crashed", offers restart + resume of the same session file. **This is the explicit engineering bar.** |
| Typed contract | Full TS API, cumulative `partial` snapshots. | Exported types `JsonAgentSessionEvent`, `RpcCommand`, `RpcResponse`, `RpcExtensionUIRequest/Response`. Delta-only `message_update` → linear stream size, ideal for a WebSocket relay. |
| Permission prompts | Would need a custom bridge from extension → server. | **Built in**: `ctx.ui.select()` inside an extension becomes an `extension_ui_request` on stdout and blocks until we write `extension_ui_response`. Phase 3 falls out of the protocol for free. |
| Session switching | `AgentSessionRuntime` replaces the session object; subscriptions must be rebound (documented footgun). | `switch_session` / `new_session` commands; event stream stays the same pipe. |
| Feature coverage | Everything. | Everything we need **except listing sessions** (no RPC command for it). |
| Cost | Zero IPC. | One extra process, JSON encode/decode — negligible for a single user. |

**Java analogy:** SDK = embedding a library in your JVM (fast, shared fate). RPC = talking to a sidecar over a pipe, like a JDBC driver talking to a DB server: a typed protocol, a bulkhead between failure domains, and you can restart the sidecar without restarting the app.

**Hybrid detail:** for the session list only, the server imports `SessionManager.list(cwd)` / `listAll()` from the SDK. These are static, read-only file scans — no agent, no model, no credentials.

**Transport:** I'll write our own ~150-line transport instead of using the exported `RpcClient`, because `RpcClient` only surfaces `JsonAgentSessionEvent` (no `extension_ui_request`, no `extension_error`), has no crash/exit callback, and hides stderr. Ours: `child_process.spawn`, strict LF framing (not `readline`, which per the docs wrongly splits on U+2028/2029), id-correlated request/response map with timeouts, backpressure-aware writes, stderr ring buffer, exit handling.

## 2. Full list of Pi records on the RPC stdout stream

**Command responses**
- `response` — `{id?, command, success, data?, error?}`. `command:"parse"` with no id = our malformed input.

**Agent / turn lifecycle**
- `agent_start`
- `agent_end` — `{messages, willRetry}` (NOT "done": retries/compaction/queue may follow)
- `agent_settled` — `{aborted}` ← the true "idle" signal
- `turn_start`
- `turn_end` — `{message, toolResults}`

**Messages**
- `message_start` — `{message}` (user / assistant / toolResult / custom)
- `message_update` — `{usage, assistantMessageEvent}` where `assistantMessageEvent.type` ∈
  `start`, `text_start`, `text_delta`, `text_end`, `thinking_start`, `thinking_delta`, `thinking_end`,
  `toolcall_start` (+`id`,`toolName`), `toolcall_delta`, `toolcall_end` (+`toolCall`), `done`, `error`
- `message_end` — `{message}` ← authoritative; replaces reconstructed partial

**Tool execution** (all may carry `parentToolCallId` for nested calls, e.g. codemode)
- `tool_execution_start` — `{toolCallId, toolName, args}`
- `tool_execution_update` — `{toolCallId, toolName, args, partialResult}`
- `tool_execution_end` — `{toolCallId, toolName, result, isError, durationMs?}`

**Queue / state**
- `queue_update` — `{steering[], followUp[]}`
- `entry_appended` — `{entry}`
- `session_info_changed` — `{name?}`
- `thinking_level_changed` — `{level}`

**Compaction & retry**
- `compaction_start` — `{reason: manual|threshold|overflow}`
- `compaction_end` — `{reason, result?, aborted, willRetry, errorMessage?}`
- `auto_retry_start` — `{attempt, maxAttempts, delayMs, errorMessage}`
- `auto_retry_end` — `{success, attempt, finalError?}`
- `summarization_retry_scheduled` — `{attempt, maxAttempts, delayMs, errorMessage}`
- `summarization_retry_attempt_start` — `{source: compaction|branchSummary, reason?}`
- `summarization_retry_finished`

**RPC-only**
- `bash_execution_update` — `{id?, delta}` (user-initiated `bash` command, not the model's bash tool)
- `extension_error` — `{extensionPath, event, error}`

**Extension UI subprotocol** (`type:"extension_ui_request"`, `id`, `method`)
- dialogs (need our response): `select`, `confirm`, `input`, `editor`
- fire-and-forget: `notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text`

Docs note: model bash-tool live output arrives via `tool_execution_update.partialResult` (bash replaces cumulative output); edit results carry `details.diff` and `details.patch` (unified).

## 3. Architecture and module boundaries

```
browser ──WebSocket(127.0.0.1)── server ──stdin/stdout JSONL── pi --mode rpc
  view  ←  state(reducer)  ←  client wire         transport (PiProcess)      └─ permission-gate extension
```

```
src/
  shared/protocol.ts        # Wire contract server<->browser: ServerMsg / ClientMsg (discriminated unions)
  shared/pi-events.ts       # Re-exports Pi's types + our runtime guard `parsePiRecord(unknown): PiRecord | Malformed`
  server/transport/jsonl.ts # LF framer (pure, unit-tested incl. U+2028, CRLF, split chunks)
  server/transport/pi-process.ts  # spawn, correlate ids, timeouts, exit/crash, stderr ring buffer
  server/agent-host.ts      # one PiProcess per project; restart/resume; relays to sockets
  server/sessions.ts        # SessionManager.list wrapper (read-only)
  server/http.ts            # static files + WS, bound to 127.0.0.1, Origin/Host check
  client/state/reducer.ts   # PURE: (UiState, UiAction) -> UiState. No I/O. Heavily unit-tested.
  client/state/actions.ts   # UiAction = ServerMsg-derived actions + local UI actions
  client/view/*.tsx         # React components; read state, dispatch intents
  extension/permission-gate.ts    # Pi extension (Phase 3)
```

Java analogy: `transport` is your Netty pipeline/codec layer, `state` is a pure domain model (think an event-sourced aggregate's `apply(event)`), `view` is the presentation layer. Dependencies only point inward; the reducer imports no React and no Node.

**Malformed events:** every stdout line goes through `JSON.parse` + a structural guard. Unknown `type` → kept as an `unknown_event` log entry (forward-compatible, Pi changes fast); invalid JSON or wrong shape → counted, surfaced in a dev "protocol errors" panel, never thrown into the reducer.

**Crashes:** child `exit`/`error` → server emits `agent_crashed {code, signal, stderrTail}`; all pending requests reject; reducer marks running tools `interrupted` and the turn `failed`; UI offers "Restart & resume" which respawns with `--session <file>`.

## 4. UI state model — a reducer over events

```ts
type UiState = {
  conn: 'connecting' | 'ready' | 'crashed' | 'disconnected';
  run: { phase: 'idle' | 'streaming' | 'retrying' | 'compacting' | 'aborting'; retry?: {...} };
  session: { id?: string; file?: string; name?: string; model?: ModelRef; thinking?: Level };
  timeline: TimelineItem[];                 // ordered render list
  messagesById: Record<string, MsgView>;    // assistant messages under construction
  tools: Record<toolCallId, ToolCard>;      // keyed for O(1) update
  pendingPrompt?: PermissionRequest;        // extension_ui_request awaiting the user
  queue: { steering: string[]; followUp: string[] };
  usage: { lastTurn?: Usage; contextPercent?: number; contextWindow?: number };
  notices: Notice[];                        // notify / extension_error / protocol errors
};

type ToolCard = {
  id; name; argsText /* streamed toolcall_delta */; args?;
  status: 'composing' | 'awaiting_permission' | 'running' | 'done' | 'error' | 'denied' | 'interrupted';
  partial?: string; result?: ToolResult; durationMs?; diff?: string;
};
```

Key transitions:
- `message_start(assistant)` → new MsgView; `text_delta`/`thinking_delta` append by `contentIndex`; `*_end` replace block with authoritative content; `message_end` replaces whole message.
- `toolcall_start` → ToolCard `composing`; `toolcall_delta` append argsText; `toolcall_end` set args.
- `tool_execution_start` → `running`; permission `extension_ui_request` for that call → `awaiting_permission`; `tool_execution_update` → `partial`; `tool_execution_end` → `done`/`error` (`denied` if the result is our block reason).
- `agent_start` → `streaming`; `auto_retry_start` → `retrying`; `compaction_start` → `compacting`; **only `agent_settled` → `idle`** (not `agent_end`).
- Idempotent and order-tolerant: deltas for an unknown id create the entity rather than crash.

Tests: Vitest over recorded JSONL fixtures (I'll capture a real session's stream once and replay it), plus hand-written edge cases: abort mid-tool, crash mid-stream, unknown event type, duplicate `message_end`, interleaved parallel tools.

## 5. Phase 3 design preview — permission gate as a Pi extension

- Loaded with `-e extension/permission-gate.ts` (Pi loads `.ts` via jiti; no build step).
- `pi.on("tool_call")`: fires **after** `tool_execution_start`, **before** execution, and can return `{block:true, reason}`. Sibling parallel calls are preflighted sequentially, so we show one prompt at a time.
- Order: (1) path check — resolve `path` args against `ctx.cwd` with `realpath` (symlink-safe); outside the project → block, no prompt. (2) session allowlist hit → allow. (3) `ctx.ui.select("…", ["Allow once","Allow for session","Deny"])` → becomes an `extension_ui_request` the UI renders as a modal.
- Default policy: read-only tools (`read`, `grep`, `find`, `ls`) pass; `write`, `edit`, `bash` prompt; **any other/unknown tool (MCP, extension tools) also prompts** — deny-by-default is safer.
- "Allow for session" key: tool name for write/edit; for bash, the exact command (option: first word). State lives in the extension process memory and resets with the session.

## 6. Stack

- **Node 24 + TypeScript (strict)**, ESM. Pi itself is TS, so we import its types directly.
- **Server:** Node `http` + `ws` (no framework needed for one WS route + static files).
- **Client:** React 19 + Vite. `useReducer` over our pure reducer (no Redux — it's one store). `react-markdown` for assistant text; edit diffs rendered from Pi's unified `patch` with a small parser (or `diff2html`).
- **Tests:** Vitest (reducer, framer, transport with a fake child process, extension path logic).
- **Run:** `npm run dev` (Vite + server) → `http://127.0.0.1:<port>`; `npm test`.

## 7. Risks

1. **Pi moves fast.** Pinned to 1.7.0 exact; our runtime guard tolerates unknown events; upgrading is a deliberate step.
2. **Bash path containment is best-effort.** The extension can check `write`/`edit`/`read` paths, but a bash command can touch anything (`cat ~/.ssh/...`, `cd /`). Pi's own security doc says the only real boundary is OS/container isolation. Mitigation: every bash call needs approval; I'll flag absolute paths/`..` outside the project in the prompt. Real containment would need a container — out of scope unless you want it.
3. **Other extensions you have installed globally** (`~/.pi/agent/extensions`) load too and could register tools. Deny-by-default for unknown tools covers this; alternatively launch with `--no-extensions` + only our `-e`, which also drops built-in MCP/codemode.
4. **Project trust:** RPC can't show the trust prompt; with `defaultProjectTrust: "ask"` project `.pi/` resources are skipped. I'll show a banner if a project has them and let you choose `--approve` per launch.
5. **Localhost attack surface:** binding 127.0.0.1 isn't enough against DNS-rebinding/CSRF from a browser tab. I'll check `Host` and `Origin` on the WS upgrade and use a per-launch random token in the page URL.
6. **Dialog timeout semantics:** if the UI disconnects while a permission prompt is open, the extension stays blocked. Server will answer `cancelled:true` (→ deny) on disconnect.
7. **Token usage on a ChatGPT subscription:** `cost` will likely be 0 / meaningless; we show tokens and context %, not dollars.

## 8. Questions for you before Phase 1

1. **Where should the project live?** In your usual folder for code projects, as `pi-desk`. (Right now it's in a temporary folder for this session.)
2. **"Block paths outside the project"** — only for write/edit (my reading of the prompt), or also for read/grep/find/ls?
3. **Other installed Pi extensions:** keep them loaded (deny-by-default gate) or launch Pi isolated with `--no-extensions`?

## 9. Phase 1 as built — where it differs from the plan above

- **The reducer moved from `client/` to `shared/`, and the server runs it too.** The server keeps the authoritative state and sends a browser a snapshot plus numbered actions; the browser applies the same reducer. A page reload or a second tab mid-stream therefore shows the partial reply, and there is no race between "load history" and "live events".
- **The launch token is exchanged for an HttpOnly cookie** (`/?t=…` → cookie → redirect to `/`) instead of staying in the page URL. Every page and the WebSocket are gated by it.
- **Pi runs with `--no-tools --no-mcp` in Phase 1.** There are no permission prompts yet, so the model cannot run commands or touch files. Phase 2 has to switch tools on to show them; see the note at the Phase 2 gate.
- **Session identity:** Pi's events carry no message id, so "the same message again" is recognised by its timestamp.
- Markdown rendering of replies is deferred to Phase 4 (replies show as plain text).

## 10. Phase 2 as built — tool visibility

Decision at the gate: **read-only tools only** (`read`, `grep`, `find`, `ls`). `write`, `edit` and `bash` wait for Phase 3.

- **Two locks on the tool set.** `--tools read,grep,find,ls --no-mcp` decides what the model is offered. A small Pi extension (`src/pi-extension/tool-guard.ts`) also blocks any other tool at execution time, because another extension can switch tools back on at run time (`pi.setActiveTools`). It fails closed, and it is the seed of the Phase 3 permission gate. `npm run smoke` proves it against the real Pi by offering the model `bash` and checking the call is refused.
- **Tool runs are stored apart from messages.** The model's request is a `toolCall` block inside an assistant message; the execution arrives in separate events. State keeps `tools: Record<toolCallId, ToolRun>` and the view joins the two by id. A progress update replaces one entry and nothing else, so only that card re-renders.
- **What Pi really sends** (checked against a recording and Pi's own tool code, not assumed):
  - `tool_execution_update.partialResult` is a snapshot of the output so far, not an increment. The reducer replaces; it does not append.
  - The `edit` tool reports `details.patch`, a standard unified diff. The diff view parses that, using the hunk header's line counts to find where a hunk ends.
  - The same result arrives twice: as `tool_execution_end` and as a `toolResult` message. The reducer accepts both and stored sessions rebuild their cards from the messages.
  - A finished tool never goes back to "running", whatever arrives late. Tools still running when Pi settles or dies become "interrupted".
- **Presentation logic is pure and separate** (`src/client/view-model/`): one-line call summaries, status wording, which end of a long output to show, diff rows. The React components only arrange the result. Expanded/collapsed is component state: it is about one tab's view, not about the session.
- **Collapsing.** A command shows its last 12 lines (the newest output), searches and listings their first 8, a file read only its line count. Each has a "show all" control; expanded output scrolls inside its card.
- **`npm run demo`** starts a stand-in for Pi (`src/demo/recorded-pi.ts`) that replays a recording through the real transport, host, reducer and UI. The tool results in it are real: `scripts/make-demo-fixture.ts` ran Pi's own `edit`, `bash` and `write` code on sample files in a temp folder, with no model involved. This is how the diff and live-output views can be seen and tested while those tools are off.
- **Recordings carry no system prompt text.** Pi's system message lists your skills; the recorder blanks it.

Still open for Phase 3: questions 2 and 3 in section 8.

## 11. Phase 3 as built — safety

Decisions at the gate: **paths outside the project are blocked for every file tool, reads included, without asking**, and **Pi starts with `--no-extensions`**.

- **Where the gate is.** A Pi extension (`src/pi-extension/permission-gate.ts`) handling `tool_call`, which Pi fires after announcing a call and before running it. It is the one place every tool call passes. The web server only sees a call after Pi has decided to run it, so a check there would be too late.
- **The policy is a pure function** (`policy.ts`): tool, arguments, project folder and standing grants in; allow, ask or block out. It has no Pi types and no UI, so it is tested directly, against a real folder tree with symlinks.
- **Path containment is judged the way the tool will read the path.** Pi does not use a path as written: it expands `~`, drops a leading `@`, accepts `file://` URLs and replaces unusual spaces. The policy normalizes the same way, follows symlinks with `realpath` (for a new file, the deepest folder that exists), refuses a symlink whose target is missing, and then **hands the checked absolute path to the tool** by rewriting the call's arguments. An absolute, normalized path passes through Pi's resolver unchanged, so what was checked is what runs.
- **What "allow for the session" grants.** For `write` and `edit`: all later file changes inside the project. For `bash`: that exact command, character for character. A shell command cannot be confined to a folder, so a broader bash grant would be a grant of everything. Grants are kept in the gate's memory per Pi session id; they are never written to disk and end with the Pi process.
- **How the question travels.** An extension can only reach the outside through Pi's dialog calls, which carry strings. The gate asks with `ui.select(title, ["once","session","deny"])`, where the title is a versioned prefix plus JSON naming the tool call and the exact path or command. Pi emits that as an `extension_ui_request`; the host decodes it into an open `PermissionRequest` in the shared state; the browser shows it on the tool's card; the answer goes back as `extension_ui_response`. Because the state is server-side, a reloaded page still shows the open question. The gate reports each decision with `ui.setStatus`, and the card records on whose authority the call ran ("You allowed this once", "Allowed without asking, under your earlier answer", "Blocked by Pi Desk's rules").
- **Fail closed, in four places.** (1) The gate blocks on a dismissed dialog, an unexpected answer, no UI, or any exception in its own code. (2) Pi exits if the extension file cannot be loaded. (3) The gate announces itself when a session starts, and the host refuses to become ready, and stops Pi, if it has not heard that. (4) The browser protocol accepts only the three answers and passes nothing else through.
- **Stop is not Deny.** Stopping answers open questions with "cancelled" and aborts; the call never runs and no denial is recorded.
- **The demo plays the gate's part too.** `recorded-pi.ts` asks in the same wire format before each recorded `edit`, `write` and `bash`, so the question round trip is tested end to end through the real host without a model.
- **Not covered.** A command you allow can do anything your account can. Files inside the project are readable without asking, including ones that hold secrets (`.env`). Instructions planted in project files can still steer the model; the gate limits what that can lead to, not whether it happens.

## 12. Plan — Pi Desk as a Mac app with a code reader (approved)

### What you asked for

1. Use it as Claude Code.
2. A first-class file viewer, integrated with the agent.
3. At most one file on screen at any time.
4. Fast navigation between references, classes and objects in the file being viewed.
5. Used on demand; the goal is to understand the code being viewed.

Mac only. TypeScript first.

### What I checked (2026-12-04, from the packages and docs, not memory)

| Item | Finding |
|---|---|
| TypeScript language server | **Already installed.** `typescript@7.0.2` (the native port, pinned in this repo) includes one: `tsc --lsp --stdio`, server name `typescript-go`. I ran it against this repo: outline, go to definition, find references, hover, project-wide symbol search and "who calls this" all work. First answer 166 ms (includes loading the project), then 2 to 20 ms. Positions are UTF-16, which is what Monaco uses. |
| Monaco | `monaco-editor@0.58.0`. Its type definitions have everything the reader needs: `readOnly`, `createDiffEditor`, `registerDefinitionProvider`, `registerReferenceProvider`, `registerDocumentSymbolProvider`, `registerHoverProvider`, and `registerEditorOpener`, the hook Monaco calls when navigation leads to another file. That hook is what keeps the reader to one file: we swap the file instead of opening a tab. |
| Electron | `electron@45.6.1` bundles Node 24.23.0 and Chrome 156. Same Node line as this project, so the server code can run inside it. |
| Fallback server | `typescript-language-server@6.1.0` (wraps the older `tsserver`), if the native one misbehaves on some project. |

### Shape

```
Electron window (Chrome)                       Node side (existing server, + two parts)
  conversation  — as today                       AgentHost ── pi --mode rpc      (unchanged)
  reader        — Monaco, read-only, one file    FileService ── reads project files
        │  WebSocket on 127.0.0.1 (as today)     CodeIntel ── tsc --lsp --stdio
        └────────────────────────────────────────┘
```

- **The window is a browser we own.** Electron opens a window on the existing localhost server. The WebSocket, the token and every test stay as they are, and the browser version keeps working. Moving to Electron's own message channel later would touch one file (`connection.ts`).
- **Reader state is view state, not session state.** Which file is open, the cursor and the back/forward history belong to one window, like "is this card expanded". They live in a client-side reducer (pure, tested), not in the shared server state.
- **Navigation is a query, not an event.** "Where is this defined?" is asked and answered once. It goes over the same socket as a request with an id and gets one answer; it does not pass through the event log.
- **CodeIntel mirrors PiProcess.** One child process per project, started on first use, speaking LSP (JSON-RPC with `Content-Length` framing). Same rules as the Pi transport: typed requests, timeouts, crash detection, restart on demand. Types come from `vscode-languageserver-protocol` (types only, no runtime dependency).
- **FileService uses the gate's rule.** The reader can open files inside the project folder only, checked by the same `resolveInProject` the permission gate uses. Size cap and binary detection.

### How the agent and the reader connect (no custom Pi tool)

Your brief rules out writing our own tools, so Pi gets no "show file" tool. Instead:

- **Reader follows Pi.** When Pi reads or edits a file, the reader shows it (a "follow" switch, on by default).
- **Links.** File and line references in Pi's replies and in tool cards open in the reader.
- **Context.** What you are viewing (file, symbol, line range, selected text if any) is attached to your next prompt as a visible chip, and sent as a short header in the prompt text.
- **Ask about this.** From a selection or a symbol: one action that puts the question in the prompt box with that context.
- **Permission questions.** A proposed edit appears in the reader as a diff before you answer; after it runs, the applied patch.

### Reader features

One file, read-only. Outline of the file. Go to definition (click a name). References list. Callers ("who calls this"). Hover for types and doc comments. Back and forward. Quick open by file name. Symbol search across the project. Hide and show with one key.

For a file type with no language server (anything but TypeScript and JavaScript at first): syntax colouring and quick open only.

### Phases (each ends with tests, how to try it, and your go-ahead)

| Phase | What you get |
|---|---|
| R1. Mac app shell | `pi-desk` opens a real window instead of a browser tab; folder picker and recent projects; menu and Dock icon. Locked down: no Node access from the page, no navigation away from our server, no new windows. |
| R2. Reader | The reader pane: open a file by link or quick open, read-only Monaco, follow Pi's reads and edits, back and forward, hide and show. FileService with the project-folder rule. |
| R3. Navigation | CodeIntel and the LSP client: outline, definition, references, callers, hover, symbol search. |
| R4. Agent integration | Viewing context on prompts, "ask about this", diffs in the reader for permission questions, links everywhere. |
| R5. Sessions and polish | The old Phase 4: session list, resume and new; model picker; token and context usage; markdown in replies; keyboard shortcuts, including for permission answers. |

### Risks

- **The native TypeScript server is new.** It may behave differently from `tsserver` on some projects. Mitigation: CodeIntel is behind an interface; the fallback server is a config switch.
- **Running our TypeScript inside Electron's Node.** Node 24 runs `.ts` files directly; I have not yet confirmed Electron's build does the same. Fallback: start the server as a child process of the app.
- **Monaco's size and web workers.** It adds several megabytes and needs worker files served by our server; the content security policy has to allow them and nothing more.
- **Electron and "no telemetry".** Electron has no telemetry of its own, but Chrome features can make requests (spell-check dictionaries, for one). R1 turns those off and ends with a check that the app makes no network requests besides Pi's model calls.
- **Scope.** The reader stays a reader. No tabs, no editing, no file tree, unless you ask.

### What does not change

Pi is still the engine, through RPC. Login is still Pi's. Sessions stay where Pi keeps them. The server still binds to 127.0.0.1 only. The permission gate and its rules are untouched.

## 13. R1 as built — the Mac app shell

- **The server is a child process of the app, not part of it.** The plan left this open. Electron's main process (`src/app/main.ts`) starts `src/server/main.ts` exactly as `npm start` does, on a free port, and opens a window on it. The server therefore runs in the same Node as in every test, a crash in it cannot take the window down, and the main process is small. The two talk over Node's message pipe: the server says `ready` with its address (token included, so it never appears in a log) or `failed` with a reason, and shuts itself down if the app disappears.
- **Electron runs our TypeScript directly**, both as the app and in its plain-Node mode. The plan's risk did not materialise. The app prefers the real `node` that `pi-desk` was run with (`--node`), and falls back to its own binary in plain-Node mode.
- **A trap worth knowing:** in an ES-module main process, Electron fires "ready" only after the entry file has finished loading. A top-level `await app.whenReady()` therefore waits forever. Startup lives in a function called from `app.whenReady().then(...)`.
- **Lock-down, in layers** (`src/app/guards.ts`, applied in `main.ts`):
  1. The page gets no Node or Electron access: sandboxed, context-isolated, no preload script at all.
  2. Navigation and redirects are allowed only within our server; new windows and webviews are denied.
  3. Every request from the window to another address is cancelled.
  4. Every device permission is refused.
  5. The browser side of the app cannot resolve any host name (`host-resolver-rules`), so even a Chrome background service has nowhere to go. Verified separately from layer 3: with layer 3 removed, the request still fails.
  The window's cookies and cache are in memory only.
- **The app tests itself.** `--self-check` starts it hidden, runs ten checks against the real page (each tries something that must be refused, plus the menu and switching projects), writes a report and a screenshot, and quits. `npm run app:check` and one Vitest test run it.
- **The named app is Electron's own bundle, relabelled.** `scripts/make-mac-app.ts` copies `Electron.app` to `dist/mac/Pi Desk.app`, renames it in `Info.plist`, adds our icon (drawn by Electron itself from an SVG, packed with macOS's `sips` and `iconutil`), adds a three-line entry script that loads `src/app/main.ts` from this folder, and re-signs it ad hoc, which is the same kind of signature Electron's bundle already has.
- **`pi-desk` starts the app's binary directly** rather than through `open`, so the app inherits the terminal's environment. That matters for later: commands Pi runs find the same tools you have in your shell. Started from Finder it would get a minimal `PATH`.
- **One window, one project, one app instance per `pi-desk`.** Switching projects in a window stops that window's server and starts another.
- **A shutdown race found by a test:** a stop request arriving a moment after "ready" killed the server before its handlers were registered, skipping the clean shutdown of Pi. Handlers are now registered before anything is announced.
- **Measured:** over 12 seconds from launch, the app's processes held sockets to `127.0.0.1` only.
- **Not covered by automation:** the native folder picker and clicking the menus. The project switch they lead to is covered.

## 14. R2 and R3 as built — the reader and navigation

Built together, at your request: select a file from a tool card, see it on the right, navigate anywhere from it.

- **Localized indexing.** Nothing is indexed up front. The language server (`tsc --lsp --stdio`, the native binary of the TypeScript 7 this app ships, started directly) starts on the first question about a TypeScript or JavaScript file. Exactly one document is open in it at a time, the file in the reader, and the server loads only the tsconfig project that file belongs to. Measured on a real project of 88 TypeScript files: reading a file under 1 ms; first outline 71 ms including starting the server; definition 3 ms, references 2 ms, hover 1 ms.
- **Questions are not events** (`src/shared/queries.ts`). "Where is this defined?" is asked once and answered once and changes nothing in the session, so it bypasses the reducer and the event log. It travels on the same socket as `{kind:"query", reqId, query}` and gets exactly one `{kind:"answer"}`. The browser keeps a small map of pending questions with a timeout; a lost connection fails them all.
- **CodeIntel mirrors PiProcess** (`src/server/reader/code-intel.ts`): typed requests matched to replies by id, a timeout on each, and a crash fails what was pending and is repaired by starting again on the next question. LSP frames messages with a `Content-Length` header counted in bytes, unlike Pi's one-record-per-line, so it has its own framer.
- **Positions.** The reader and Monaco count lines and columns from 1 in UTF-16 units; LSP counts from 0. The conversion is in one place on the server, and the client insists on UTF-16 at start-up.
- **The file rule is the gate's rule** (`file-service.ts`): the reader opens files inside the project folder only, checked by the same `resolveInProject` the permission gate uses. One read-only exception: TypeScript's own library declarations, so "go to definition" on `Array` can show them. Folders, binary files and files over 2 MB are refused with a plain reason.
- **One file, no tabs.** Monaco calls a hook when navigation leads to another file (`registerEditorOpener`); the reader swaps its single model there. History replaces tabs: a client-side reducer keeps back and forward stacks and records the cursor position, so Back returns to the exact spot.
- **Monaco is loaded lazily and trimmed.** It is a separate 3.4 MB chunk fetched the first time a file is opened; the conversation bundle grew by 13 KB. Monaco's own in-browser TypeScript, JSON, CSS and HTML language services are left out: a second, partial language service in the page would disagree with the real one.
- **What is clickable is decided by pure functions** (`view-model/links.ts`): `ls` and `find` lines, `grep` hits with their line number, and the path of `read`, `edit` and `write` cards. The server still decides whether a path may be opened.
- **Code links in the page address:** `#open=src/a.ts:12` opens that place. The app's self-check uses it to test the reader inside the real window.
- **Two bugs found on the way.** (1) Opening a file by relative path lost its outline: the server's absolute path arrived mid-flight and the answer was discarded as stale. Answers are now matched to the navigation that asked. (2) Pressing Stop on an open permission question could be recorded as "You denied this", because the host withdrew the question before Pi had heard the abort. The host now aborts first. `npm run smoke` checks this against real Pi.
- **Not built yet** (from the R2 list): quick open by file name, and the reader following the files Pi reads. Navigation for languages other than TypeScript and JavaScript needs their language servers.

## 15. R4 as built — the reader and the agent working together

Also finishes the two items left over from R2 (open by name, follow Pi).

- **What you are viewing travels as text** (`src/shared/viewing.ts`). Pi's `prompt` command takes a string, and your brief rules out custom tools, so the context is a header at the top of the message: `[Viewing src/reader.ts:18-24 in parseFeed]`, followed by the selected text in a fence when there is a selection. The model reads it as part of your message. The same module recognises the header in the stored message and the UI draws it as a chip. The path is relative to the project so Pi can pass it straight to `read`. A selection is cut at 4,000 characters; the fence is four backticks and any four-backtick run inside a selection is shortened, so a selection cannot end the block early and fake a second header.
- **Attached by default, visibly, and one click to leave out.** The chip above the prompt box is the whole control. Nothing is sent that is not shown there.
- **"Ask Pi about this" is not a separate feature**: ⌘L in the reader moves the keyboard to the prompt box with the current view attached. The selection is already the context.
- **A change awaiting permission opens as a diff automatically** (`ProposalDiff.tsx`). The "after" text is computed in the browser from the call's arguments by the same rule Pi's edit tool applies (`applyEdits`: each `oldText` exactly once, no overlaps, all found in the original). If the rule is not met there is no preview, and Pi's tool would refuse the edit for the same reason. Nothing is written by the preview. It is computed once per call and then left alone, so after you allow the call it reads as the record of what was applied. The buttons stay on the card in the conversation: one place to answer.
- **Links in replies are checked against the project's file list** (`linkify.ts`). A piece of text becomes a link only if it names a file that exists, and only if exactly one file fits a shortened name. That is what keeps "Node.js" and "e.g." from being underlined.
- **The file list** (`file-list.ts`) is `git ls-files -co --exclude-standard` in a repository (tracked plus untracked, minus ignored; 550 files in 38 ms on a real project), or a bounded walk that skips the usual generated folders. It is fetched when the app connects, after each run, and when ⌘P is pressed.
- **Open by name** ranks by subsequence match with bonuses for the file name, word starts and adjacent characters. Two fits are tried per file and the better kept: everything inside the file name, and the latest fit over the whole path. A test caught the first version failing "ios reader": it committed to the file name too early.
- **Follow Pi is off by default.** The plan said on. You described the reader as something used on demand to understand the code in front of you; a view that moves by itself while you read works against that. It follows only calls that start after you switch it on, and only while the reader is open.
- **Not built:** Allow and Deny buttons inside the reader (the mock had them); they are on the card only.

## 16. R5 as built — sessions and polish

- **Listing sessions uses Pi's SDK; everything else stays RPC.** Pi's RPC can switch to a session and start a new one but cannot list them. `SessionManager.list` from the SDK does, read-only, as section 1 planned. The SDK is loaded on first use (about 0.6 s, once); a listing then takes about 5 ms. Sessions stay where Pi stores them.
- **Switching is validated.** The browser names a session file; the host switches only if that file is one Pi lists for this project. Without the check, a page could have made Pi open any file as a session.
- **Not under a running turn.** New session, switch, model and thinking level are refused while Pi is working, with a message that says so.
- **Grants do not carry over.** The permission gate keeps "allow for the session" per Pi session id. `npm run smoke` checks against real Pi that a grant given in one session is not honoured in a new one.
- **Model and thinking level are per session.** Checked in Pi's source: through RPC, `set_model` and `set_thinking_level` do not write your defaults (`persist` is off). Pi refuses a model of a provider you are not logged in to; the refusal is shown.
- **Usage comes from Pi** (`get_session_stats`), asked for at start, after each model turn, and when a run ends. The header shows the context percentage and the session's total tokens; the tooltip has the breakdown and the cost at list prices.
- **Markdown: parse with a library, render ourselves** (`Markdown.tsx`). `marked` turns the text into a token tree; our code turns known token types into React elements. No HTML string is built or injected, so text from the model cannot become markup; raw HTML in a reply is shown as characters. Only `http`, `https` and `mailto` links are links. A file name in backticks or in plain text becomes a link into the reader when the project has that file.
- **Keys for permission answers** use the Command key (⌘↵, ⇧⌘↵, ⌘D), not bare letters, so typing your next prompt cannot answer a question by accident.
- **A path bug found by the smoke test:** Pi files sessions under the folder's real path (`/private/tmp/...` on a Mac for `/tmp/...`). The listing now asks for the same spelling; before, a project opened through a symlinked path showed no sessions.

### What the plan listed and is not built

- Navigation for languages other than TypeScript and JavaScript (each needs its language server).
- Allow and Deny buttons inside the reader; they are on the card only.
- Links to web pages in replies open a browser tab in the browser form; in the Mac app they do nothing, because the window is not allowed to open anything.

## 17. Image attachments, as built (2026-12-05)

Asked for after the plan: "a way for me to upload images and button by default should open desktop".

- **From the docs, not memory.** Pi's `prompt` command takes `images: [{ type: "image", data: <base64>, mimeType }]` (`docs/rpc-commands.md`). Pi scales each image to at most 2000 by 2000 pixels and 4.5 MiB before events and the session file see it (`images.autoResize`, `docs/models.md`). A model's `input` list says whether it takes images.
- **Image bytes never ride in the state or on the WebSocket** (`shared/images.ts`). The state is sent to the page in full on every connect, and Pi repeats a message's image in several events. So the agent host passes everything from Pi through `BlobStore.externalize`: each inline image moves into an in-memory store keyed by its SHA-256, and a reference `{ ref, mimeType, bytes }` takes its place. The reducer and the page only ever see references. Java analogy: a row that holds a BLOB id, not the BLOB.
- **Two HTTP routes carry the bytes** (`web-server.ts`). `POST /upload` takes one image as the raw request body and answers with its reference; `GET /blob/<ref>` serves it. The prompt message then names references (`images: [ref, …]`), and the host turns them back into base64 for Pi. The WebSocket limit stays at 2 MiB.
- **The upload is the only request that changes anything, so it is the only one that must carry our own `Origin`**, besides the session cookie. Its kind is decided from the first bytes (`sniffImageType`), never from the name or the declared type; SVG is refused because it is markup. A served image has a fixed content type, `nosniff`, and a policy that lets nothing in it run if the URL is opened directly.
- **The store is a cache, not the record.** It holds at most 512 MiB and drops the least recently used image first. Pi's session file is the durable copy; loading a session fills the store again. Nothing is written to disk by Pi Desk.
- **The Desktop default is done from outside the page** (`app/image-picker.ts`). A web page cannot say where its file dialog starts, and the window has no channel into the app (no preload script), by design. The app uses the browser's debugging protocol to be told when the page opens a file chooser, shows its own dialog with `defaultPath` set to the Desktop, and hands the chosen files to the same `<input>`. The page has no code for this and behaves the same in a plain browser, where the browser's dialog opens instead.
- **One code path in the page** for the button, ⌘V and drag and drop (`Composer.tsx`, rules in `view-model/attachments.ts`): choose what fits, upload, show a chip per image, hold Send until uploads finish. A drop anywhere on the window is caught, which also stops the browser from trying to navigate to the dropped file.
- **Checked:** 38 unit tests (`test/images.test.ts`); the app's self-check clicks the button with a stand-in for the dialog and sees the image arrive (`npm run app:check`); `npm run smoke` uploads a red image and the model answers "Red". Five planted bugs were each caught.
- **Not built:** attaching other kinds of file (PDF, HEIC); showing images that a tool returns (they are still counted on the card, not drawn); remembering the last folder used (the dialog always starts at the Desktop).

## 18. Folders at any time, and a fault when opened from the Dock (2026-12-05)

Asked for: "should not ask me to open a folder each time it start; adding a folder to a conversation should be able to happen anytime during the conversation". Reported at the same time: something "keeps on jumping and appearing on the screen".

### The fault

- **What it was.** Opened from the Dock, the app is given no Node to run its server with, so it used its own main program in plain-Node mode, and the server started Pi the same way. macOS lists a process of an app's main program that touches the window system as an app. Pi does (for the clipboard), so it appeared in the Dock as "pi" with the generic "exec" icon, bouncing for ever. Started with the `pi-desk` command it never happened, because the command passes a real Node.
- **The fix.** The server now runs on the app's helper program (`guards.ts: helperBinary`), which is marked background-only and is what Electron runs its own child processes on. Pi inherits it.
- **The check.** The self-check asks macOS for the Dock apps among the server's descendants and fails if there is one. `npm run app:check -- --real-pi --from-dock` fails on the old code with exactly `"pi"`.

### Starting without a folder

- **No dialog at start.** Opened with no project, the app starts the server in its own folder (`<settings>/conversations`, with `--without-folder`) and shows the conversation. The header says "no folder". Run from the home folder, `pi-desk` does the same instead of refusing.
- **A flag name that did not work.** The server's options allow `--no-<x>` to switch `<x>` off, so `--no-folder` was silently read as "folder: off". The flag is `--without-folder`. The in-app check caught it.

### Adding folders

- **Pi's working folder cannot move**, so an added folder is a second place the permission gate allows, not a change of project. The policy takes a list of folders beside `cwd` (`policy.ts`) and judges each by its real location, as it does the project.
- **How the gate learns the list** (`pi-extension/folder-list.ts`). The gate runs inside Pi, and Pi gives an extension no way to receive a message from outside. So the server writes the list to a file in a private temporary folder and passes its path in Pi's environment; the gate reads it before every tool call. That is what makes "at any time" true: a folder added while Pi is working counts from the next tool call. Java analogy: a properties file an admin tool rewrites and the service re-reads per request, where the service has no management API.
- **Reading is strict.** The file names the session it is for, and the gate ignores a list for another session. A folder that is gone, is a file, or would take in the home folder is dropped. The file's own folder is sealed: no file tool may touch it even if a folder containing it is added, so an allowed write cannot be used to grow the list.
- **Who may name a folder.** In the app the page sends only "show the dialog". The server passes that to the app over the pipe it already has to its parent; the app shows the Mac's folder dialog and sends the choice back the same way. A path sent by the page is refused. In the browser form there is no dialog, so the page sends a path and the server checks it.
- **Telling Pi.** The server puts one line in front of the next prompt when the list has changed (`shared/folders.ts`), and the page draws that line as a label. A reopened session is told again with its first prompt.
- **Remembering.** `folder-store.ts` keeps session id to folders in one JSON file in Pi Desk's settings folder. Pi's session files are untouched. A new session starts with no folders.
- **The reader** lists an added folder's files by full path and opens them; everything else is still refused.
- **Checked:** 38 unit tests (`test/folders.test.ts`); in the app, started as from the Dock with the real Pi: no dialog, no Dock app, and a folder added through the dialog (`npm run app:check -- --no-project --from-dock --real-pi`); `npm run smoke` shows a read blocked, allowed after the folder is added, and blocked again after it is removed. Seven planted bugs: five caught at once, two exposed missing tests, which were added.
- **A mistake while building this:** the launcher test started the real app once, because running `pi-desk` from a home folder now opens it. A window appeared for under a minute. The launcher has a `--dry-run` for the tests now.
- **Not built, not checked:** while a prompt is running, Pi is not told of a new folder (the gate allows it at once; Pi hears of it with the next prompt). Go to definition and references inside an added folder have not been checked: the language server is started for Pi's working folder.

## 19. Auto-approve local (2026-12-05)

Asked for: "approve any operation that will happen only on [the] machine like grep or any bash commands; unless some write is going to happen outside my computer I don't want to be notified." Then: "build the simpler first version without the proxy."

### What changed in principle

- **Section 11 said a broader bash grant would be a grant of everything.** That still holds for a grant judged by the command's text. This mode does not judge by text: a command nobody was asked about runs inside macOS's sandbox with the internet off. The text is only read to decide which commands to ask about first.
- **Permissions are organized by where the effect lands**, not by tool: on this Mac (no question), reaches the internet (question), refused by a fixed rule (no question). "Ask every time" is unchanged and is still what a project starts in.

### How it works

- **The mode and the saved answers are in one file** (`permission-settings.ts`, `permissions/permissions.json` in the settings folder), per project with a default. The server is the only writer. The gate reads it before every tool call, the same arrangement as the added folders, so a change of mode counts from Pi's next step. The file's own folder is sealed against the file tools and against sandboxed commands.
- **The policy** (`policy.ts`, `env.auto`): file changes allowed; a command is classified by `internet.ts`; local ones are allowed to run offline, internet ones are asked about unless a saved answer covers the whole line.
- **Reading a command** (`internet.ts`): split at `;`, `&&`, `|` and the like with quotes respected, find the program past `VAR=x`, `sudo`, `env`; a table says which programs and subcommands fetch and which can send. `bash -c "…"` is read inside. Where there is a `$(…)` or backticks it is read a second time without regard to quotes.
- **Fetch or send.** A fetch (`npm install`) may be saved as program plus subcommand. A send (`git push`, `curl -d`) is asked every time. The two cannot be told apart reliably on the wire, only by name, which is why the user is the judge of each send.
- **`bash` is now Pi Desk's own tool** (`bash-tool.ts`): Pi's implementation, registered under the same name. The gate leaves a plan per call id (as usual, or with a sandbox profile), and the tool runs a call only if it finds its plan. Pi's spawn hook wraps the command in `sandbox-exec`; the command the model wrote and the card shows is unchanged. A call the gate did not see is refused, which is a second lock.
- **Asking for the internet.** A sandboxed command whose output reads like "no internet" gets a line appended telling the model to run it again with `PI_DESK_INTERNET=1` in front. The gate treats that marker as a request and asks the user. The tool's guidelines say the same up front.
- **The page**: a mode button in the header with the saved answers; the question says what in the command reaches the internet and what each answer covers; each card records why a call ran without a question.

### A mistake caught while building

- **The first sandbox profile let connections by IP address out.** `(allow network* (local ip "localhost:*"))` was meant to permit listening on localhost; it also matches an outgoing connection to anywhere. A request by host name failed (no DNS), which is what the first trial looked at; a request by address went through. The profile now allows outgoing connections by their far end only. The unit test connects by address and requires the refusal to be immediate.

- **The settings file sealed the folder that conversations without a project run in.** The file was `permissions.json` directly in Pi Desk's settings folder, and the folder holding it is sealed whole. That folder also holds `conversations/`, where a thread with no project folder runs, so in such a thread the file tools treated their own folder as off limits and sandboxed commands could not write there. Found the same day, when the owner asked whether the change was live. The file now has a folder of its own (`permissionsFileIn`), and a test checks that a conversation beside it is not sealed. The smoke test did not catch it because it runs with a project folder.

### Limits, all stated in the README

- Local files are not protected, by request. A few places that run things by themselves are closed to sandboxed commands (shell profiles, LaunchAgents, `~/.ssh`, git's global settings).
- A file written now can be run later outside the sandbox (git hook, package script).
- `localhost` is reachable, so anything on this Mac that forwards to the internet is too.
- The sandbox is `(allow default)` with denials. It is not a wall against a command written to get around it.
- macOS only. Elsewhere the mode is not offered and the gate does not honour it.

### Checked

- 35 unit tests (`test/auto-local.test.ts`), among them Pi's real `bash` tool run under the sandbox with no model: local work and `localhost` succeed; a connection by address, a write to the settings folder and `open` are refused.
- `npm run smoke` with the real Pi and model: a local command runs with no question; a socket to another address is refused; `curl` is asked about with the four answers and does not run when denied.

### Not built

- Asking per host while a command runs, without a re-run (needs a proxy in the server).
- Editing the list of commands that fetch or send.
- Limiting where sandboxed commands may write.


## 20. Workspaces, threads and the knowledge base (2026-12-05)

Asked for: several features in one repository at once, each in its own worktree; work across repositories; an
explainer and artifacts (data flow, architecture, problems and solutions) for each conversation; quick
navigation between them; seeing which folders a conversation deals with; snapshots and artifacts kept in the
knowledge base; and one view of memory, context used and the explainer. Mock-ups were agreed first (five
screens); this section is what was built from them.

### The model

- **Workspace**: a name and folders. **Thread**: one Pi session plus what Pi Desk adds to it (title, folders
  with read or write, worktree, topic). **Artifacts**: files in the thread's work folder in the knowledge base.
- **One `AgentHost` per open thread** (`thread-hub.ts`). `AgentHost` did not change shape: it is still one
  conversation, one Pi, one working folder. The hub starts a host when a thread is first shown, keeps it
  running in the background, and stops idle unwatched ones above four. Java analogy: a registry of actors with
  lazy creation and idle eviction.
- **The page shows one thread at a time.** The server sends `{kind: "hub"}` (the whole list and which thread
  this page shows) before that thread's snapshot. A page that changes thread drops the old conversation until
  the new snapshot arrives, so an action of the old thread can never be applied to the new one.
- **A thread owns its folders, not the session.** The host's `folderStore` is an adapter onto the thread
  record. The gate still reads a file, one per thread.
- **Sessions from before** are taken in as threads the first time their folder is seen, with the folders the
  old `folder-store.ts` remembered for them.

### Decisions worth knowing

- **A thread never uses Pi's `--continue`.** "The folder's last session" may be another thread's. A thread
  resumes the session file it names, or starts a new session.
- **Read-only is a rule of the policy, not of the list.** `policy.ts` takes `readOnly`; of all the folders a
  path is in, the deepest decides, so the thread's work folder stays writable inside the project's read-only
  notes folder. A damaged list closes every folder.
- **Worktrees go beside the repository** (`../.worktrees/<repo>/<topic>`), never inside it, and are never
  removed by Pi Desk.
- **The snapshot holds no conversation.** The knowledge base's own rule is that unredacted conversations do not
  belong in it. A snapshot is state: folders, branches, changed files, figures, artifacts, the user's note.
- **Artifacts are written by Pi, on request, into a folder it may write in.** Pi Desk has no model. The request
  is a visible message (`artifact-prompts.ts`).
- **The explainer is a script, played in the page**, not a video file: scenes, lines and SVG pictures. A
  finished `.mp4` beside the script is played instead when there is one.
- **Narration is Kokoro `am_fenrir` or nothing.** Built per line, only for lines that changed, by a Python
  process with the network off. No fallback voice.
- **`/kb/<path>`** serves pictures, sound and video from the knowledge base and nothing else; never from a
  `traces/` folder, a hidden file or through a link out of it; with a sandbox policy on the response.

### A fault found with the real Pi

- The thread's work folder was made after Pi had started. The header (computed fresh) said "write"; the gate's
  file was from the start of the session and had only the notes folder, so the write was refused as read-only.
  The gate's list is now brought up to date before every prompt and whenever the work folder is made
  (`ThreadHub.syncFolders`). The unit tests had passed because they made the folder through the hub.

### Review by four agents (2026-12-05)

Four agents attacked the change, each from one side: security, lifecycle and races, the page, data on disk.
Each wrote tests that proved its findings. What they found and what was done:

| Found | Done |
|---|---|
| The server's `git status` ran `core.fsmonitor` from a `.git/config` Pi may write; `worktree add` ran `post-checkout` | git runs with both off, and with no network |
| `TRACES/`, `VENDOR/`: a sealed, trace or read-only place reached in another spelling on a case-blind disk | Paths are compared in the disk's own spelling (`realpathSync.native`) |
| Read-only was a deny list matched by string: a link, a stale list or a removed thread opened the folder | Turned round: writable only if the thread says so by name; an unknown thread closes everything; a stray entry in the gate's file closes everything |
| A workspace made by name (no dialog) got the knowledge base project of that name; a title got an existing work folder to write in | In the app a workspace needs the dialog; a new topic never takes a folder that exists |
| The first message, as the made-up title, became a folder name and a snapshot heading | Auto-titled threads are filed under a plain name |
| Narration written through a link; an explainer read through one | Links are refused for the explainer folder and its audio |
| ⌘↵ in a dialog also answered the permission question underneath | Shortcuts rest under a dialog and off the conversation view |
| A thread opened while being archived; a second Pi started while the first was stopping; a viewer left behind by a closed socket; a prompt lost to eviction | Archived first, then stopped; no start while stopping; closed sockets show nothing; five seconds of grace after leaving |
| A remote-only branch was made anew from local HEAD | Started from the remote branch, tracking it |
| Changed files as git quotes them; a partial narration build replaced old sound; two scenes with one id | `status -z`; all lines checked before any is moved; ids made unique |
| `workspaces.json` and `settings.json` were outside the sealed folder | Both are in it |

Left as they are, and listed in the README's limits or here: no lock on `workspaces.json` between two windows;
a half-failed two-worktree request leaves the first worktree (the message says so); checkboxes inside code
fences are counted in `problems.md`; a worktree of a repository nested in another lands inside the outer one;
dialogs have no focus trap; archived threads cannot be restored from the page.

### Read anywhere (2026-12-05)

Asked for: "I want Pi to have the freedom to access and read any file anywhere, but the main context for the
project would be the folders I explicitly mentioned in the thread."

- **The wall is now two walls.** Until here the thread's folders were both the context and the limit of
  reading. With the switch on they are the context and the limit of *changing*; reading goes anywhere.
- **One switch for everything** (`readAnywhere` in the permission settings), off unless chosen, read by the
  gate before every call like the mode. Only an explicit `true` in the file turns it on.
- **A deny list instead of an allow list** (`secrets.ts`): folders and files in the home folder that hold keys
  and logins, and file names that mean a secret anywhere. Judged by the real path, so a link with an innocent
  name does not get around it. A search of a folder that contains such a place is refused; listing it is not.
- **The reader follows the same rule**, by calling the same `evaluate`.
- **It makes the open question about the memory picker smaller.** The picker's risk was Pi being given another
  project to read with no dialog. With reading open by choice, what is left of it is write access to another
  thread's work folder.
- **Not changed:** shell commands. They were never confined for reading.

### Checked

- `test/read-anywhere.test.ts`: the policy, the list, the switch, the gate reading it mid-run, the reader.
- `test/workspaces.test.ts`: the store, read-only folders in the policy and the gate's file, real git worktrees
  in temporary repositories, the knowledge base listing and its refusals, snapshots, narration with a stand-in
  for Kokoro, the hub with a scripted Pi (start, import, switching, eviction, archive, folders), and a page
  over a real socket (`/kb/` included).
- In the browser, against a scratch state folder and knowledge base, with the real Pi: new thread with a
  worktree, switching threads, the overview, the knowledge base, ⌘K, a snapshot, narration built with the real
  Kokoro, and Pi writing `problems.md` after the permission question.
- `npm run app:check`, also with `--real-pi` and `--no-project --from-dock --real-pi`.

### Not built

- Reviewing what a thread wants to add to the project's DECISIONS and STATUS notes (in the mock-up).
- Search across threads and memory files. The ⌘K jump box was removed on 2026-12-05; the sidebar is the way around until search is thought through again.
- Rendering the explainer to a video file.
- Removing a worktree or a branch from Pi Desk.
- Read-only folders are not enforced on shell commands (see the README's limits).

## 21. A non-zero exit code is not a failed tool (2026-12-05)

Asked for: no red "failed" card for a command like `ls -d ~/.pi/agent ~/.config/pi* 2>/dev/null`, which printed what was wanted and exited with 1 because one of the names does not exist. The owner read the card as Pi lacking access to a folder.

- **A shell command that ran to its end and returned a non-zero code is shown as `○ … exit N`**, in the muted colour, with its output in the ordinary colour (`shellExit` in `tool-card.ts`). Pi's closing line "Command exited with code N" is taken out of the shown output, since the status says it.
- **Still "failed", in red:** a command that did not run to its end (timed out, stopped), one that was denied or blocked, and every other tool's error.
- **The cost, accepted:** a real failure that is only an exit code, such as failing tests, is quieter too. The output is still there, and Pi is told the same as before; only the card changed.
- **Checked:** unit tests for the reading of the result, a rendering test for both cases, and one real run in a scratch project (`ls -d notes.txt no-such-file-xyz`).

## One quiet line under the message box (2026-12-05)

Asked for: the row under the message box "feels cluttered"; keep the model choice and the project's name, drop `read`/`write`, and "rw is always acceptable, should not be asking it ever"; approvals for the rest stay.

- **File changes in a thread's folders are never asked about**, in either mode (`policy.ts`, rule 3). A folder added as read only is still refused. The "allow file changes for the session" grant is gone with the question. The wire format still knows a `change` question and an `auto` decision, so sessions recorded before this still read.
- **The two modes are now only about commands**: "Every command" (was "ask every time") and "Internet commands only" (was "auto-approve local"). The stored values `ask` and `auto-local` are unchanged.
- **The row is two words**: the project's name (panel: folders, "+ folder", read only per added folder, "Read anywhere") and the model's name (panel: models, thinking, "Pi asks before", saved internet answers, usage). How full the context is appears in the row only from 80%.

## 22. Asking for a folder, and outcomes (2026-12-07)

Asked for: "each time I am stuck at this flow … show a dialog and get permission", a way to view, add and remove a thread's folders; and five roadmap themes taken from an essay on the cost-to-outcome frontier: outcome cards, run receipts, evidence-backed memory, an evaluation bench before routing, bounded workflows.

### Asking for a folder

- **Where the question comes from.** The policy (`policy.ts`) still refuses a file tool on a path outside the thread's folders. When that is the only reason, the refusal carries a suggested folder (`suggestFolder`): the repository the path is in, else the deepest folder of it that exists. Nothing is suggested for the home folder or one holding it, a place that holds secrets or has one inside it, Pi Desk's sealed folders, or a path whose location cannot be made out.
- **The gate asks** (`permission-gate.ts`) with a new question kind, `folder`, whose only answers are `session` ("add it") and `deny`. The wire format refuses a folder question offering anything else.
- **Order matters.** The server adds the folder (`ThreadHub.grantFolder`: read for a reading tool, read and write for a change; never the knowledge base or a folder inside the working folder) and rewrites the gate's folder file *before* it passes the answer on. The gate then judges the same call again on the new list, so what was approved is exactly what lets the call run. If the folder did not make it into the list, the call stays refused.
- **Folders in play** gains **+ folder** (the app's dialog; a typed path in the browser form), and for an added folder **Make read only / Allow changes** and **Remove from thread**. A thread's folder can be added from the dialog while its Pi is asleep.

### Outcomes

**Removed 2026-12-09**, whole: the panel, the store, run receipts, the wire messages (protocol version 13). Kept below as a record of what was built.

- **One record per thread** (`shared/outcomes.ts`, stored by `server/outcome-store.ts` in `permissions/outcomes/`, the sealed folder). All rules are in one pure function, `editOutcome`, used by the server and the tests.
- **Receipts come from what the hub already sees** (`ThreadHub.trackRun`): a run opens when the conversation's run phase leaves idle and closes when it returns (or Pi stops). Tokens and cost are the growth of Pi's session totals; Pi reports totals just after a run ends, so the last closed run takes them when they arrive. Unknown stays null; totals that went down (a new session) are unknown, not negative.
- **The page hears of changes** through a new server message, `outcome_changed`, and reads the record again (`query: outcome`). Protocol version 12.
- **Not built:** automatic routing between models (the bench only describes, by design, until there is evidence); running an evaluation case in a fresh thread with one click (the panel says to use a new thread); lessons are not put in front of every prompt, only workflow stages and an explicit briefing, so the owner sees when they are used.
