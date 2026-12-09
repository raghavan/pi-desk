import { useState } from "react";
import type { PermissionChoice } from "../../shared/permission-wire.ts";
import type { AssistantStatus, Block, PermissionRequest, ToolRun } from "../../shared/state/app-state.ts";
import type { ReaderTarget } from "../state/reader-reducer.ts";
import { LinkedText } from "./FileLink.tsx";
import { diffStats, newFileRows, parseUnifiedPatch, previewEdits, splitLines } from "../view-model/diff.ts";
import type { DiffRow } from "../view-model/diff.ts";
import { cardFile, outputLineLink } from "../view-model/links.ts";
import type { LineLink } from "../view-model/links.ts";
import { PHASE_LABEL, PREVIEW_LINES, excerpt, permissionPrompt, permissionRemark, plural, shellExit, statusText, summarizeCall, toolPhase } from "../view-model/tool-card.ts";
import type { ToolPhase } from "../view-model/tool-card.ts";

type ToolCallBlock = Extract<Block, { type: "toolCall" }>;

const GLYPH: Record<ToolPhase, string> = {
  preparing: "…",
  queued: "…",
  asking: "?",
  running: "●",
  done: "✓",
  error: "✕",
  interrupted: "–",
  skipped: "–",
};

/** A command that ran and returned a non-zero exit code: neither a tick nor a cross. */
const EXIT_GLYPH = "○";

/** The keys that answer a permission question (handled in `App.tsx`). */
const KEY_HINT: Record<PermissionChoice, string> = { once: "⌘↵", session: "⇧⌘↵", project: "⇧⌘↵", all: "", folder: "⌘↵", "folder-read": "", each: "", deny: "⌘D" };

/** Rows of a diff shown before the reader asks for all of them. */
const DIFF_PREVIEW_ROWS = 40;
/** Lines of an error shown before the reader asks for all of them. */
const ERROR_PREVIEW_LINES = 20;

/**
 * One tool call: what was asked (from the assistant message), joined with what
 * happened (from the tool events). Whether a section is expanded is this
 * component's own state — it is about this tab's view, not about the session,
 * so it does not belong in the shared reducer.
 */
export interface ToolCardProps {
  block: ToolCallBlock;
  run: ToolRun | undefined;
  messageStatus: AssistantStatus;
  live: boolean;
  cwd: string;
  /** The open permission question for this call, if Pi is waiting on one. */
  permission?: PermissionRequest | undefined;
  onPermission?: ((requestId: string, choice: PermissionChoice) => void) | undefined;
  /** Where the question stands among this step's calls (see `questionPlace`). Empty or left out when it is the only one. */
  place?: string | undefined;
  /** An answer is on its way to the server and has no result yet. Left out, a clicked answer counts as sent. */
  answering?: boolean | undefined;
  /** Show a file in the reader pane. When absent, file names are plain text. */
  onOpenFile?: ((target: ReaderTarget) => void) | undefined;
}

export function ToolCard(props: ToolCardProps) {
  const { block, run, messageStatus, live, cwd, permission, onPermission, answering, onOpenFile, place } = props;
  const [showArgs, setShowArgs] = useState(false);

  const name = run?.name || block.name || "tool";
  const args = run?.args ?? block.args;
  const phase = toolPhase(run, messageStatus, live, permission !== undefined);
  const call = summarizeCall(name, args, cwd);
  // A command that returned a non-zero exit code is shown as that, not as a failed tool.
  const exit = phase === "error" ? shellExit(run, call.kind) : null;
  const output = exit ? exit.output : (run?.output ?? "");
  const failed = phase === "error" && exit === null;
  const label = exit ? `exit ${exit.code}` : PHASE_LABEL[phase];

  const rows = changeRows(call.kind, args, run);
  // +/− counts are shown for an edit that happened or is proposed. Not for a
  // failed one (nothing changed), and not for a write: the previous content of
  // the file is unknown here, so "+4 −0" would be a guess.
  const stats = rows && call.kind === "edit" && !failed ? diffStats(rows) : null;
  const status = statusText(phase, run, call.kind);
  const file = onOpenFile ? cardFile(name, args, cwd) : null;
  const linkFor = onOpenFile ? (line: string) => outputLineLink(name, args, line, cwd) : undefined;

  return (
    <section className={`tool tool-${exit ? "exit" : phase}`} aria-label={`${name} ${call.target} — ${label}`}>
      <header className="tool-head">
        <span className={`tool-glyph${phase === "running" ? " pulse" : ""}`} aria-hidden="true">
          {exit ? EXIT_GLYPH : GLYPH[phase]}
        </span>
        <span className="tool-name">{name}</span>
        {call.kind === "shell" && call.target !== "" && <span className="tool-prompt">$</span>}
        {file && onOpenFile ? (
          <button
            type="button"
            className="tool-target filelink"
            title={phase === "asking" ? `Show the proposed change to ${call.target} in the reader` : `Open ${call.target} in the reader`}
            // While the change is only proposed, show it as a diff; afterwards, the file as it now is.
            onClick={() => onOpenFile(phase === "asking" && (call.kind === "edit" || call.kind === "write") ? { ...file, proposal: block.toolCallId } : file)}
          >
            {call.target}
          </button>
        ) : (
          <span className="tool-target" title={call.target}>
            {phase === "preparing" && call.target === "" ? `${block.argsText.length} characters so far` : call.target}
          </span>
        )}
        {call.note !== "" && <span className="tool-note">{call.note}</span>}
        {stats && (stats.added > 0 || stats.removed > 0) && (
          <span className="tool-stats">
            <span className="plus">+{stats.added}</span> <span className="minus">−{stats.removed}</span>
          </span>
        )}
        <span className="tool-status">{status}</span>
        <button type="button" className="link" aria-expanded={showArgs} onClick={() => setShowArgs((v) => !v)}>
          {showArgs ? "hide arguments" : "arguments"}
        </button>
      </header>

      {showArgs && <pre className="tool-args">{args === undefined ? block.argsText || "(none)" : JSON.stringify(args, null, 2)}</pre>}

      {permission && <PermissionBox key={permission.requestId} request={permission} onPermission={onPermission} answering={answering} place={place} />}

      {rows && rows.length > 0 && (
        <>
          {call.kind === "edit" && run?.patch === undefined && phase !== "done" && (
            <p className="tool-remark">{failed ? "The change that was attempted:" : "Proposed change (not applied yet):"}</p>
          )}
          {call.kind === "write" && phase === "asking" && <p className="tool-remark">Contents to be written:</p>}
          <Diff rows={rows} />
        </>
      )}

      {failed ? (
        <Output text={output || "The tool failed without a message."} limit={ERROR_PREVIEW_LINES} keep="head" tone="error" />
      ) : (
        output !== "" && rows === null && (
          <Output text={output} limit={PREVIEW_LINES[call.kind]} keep={call.kind === "shell" ? "tail" : "head"} linkFor={linkFor} onOpenFile={onOpenFile} />
        )
      )}

      {run?.truncation && (
        <p className="tool-remark">
          Pi kept {run.truncation.outputLines} of {run.truncation.totalLines} lines.
          {run.truncation.fullOutputPath ? ` Full output: ${run.truncation.fullOutputPath}` : ""}
        </p>
      )}
      {run !== undefined && run.clippedChars > 0 && <p className="tool-remark">{run.clippedChars} more characters are not shown.</p>}
      {phase !== "asking" && run?.permission !== undefined && <p className="tool-remark tool-authority">{permissionRemark(run.permission)}</p>}
    </section>
  );
}

/**
 * The question Pi is waiting on. It shows what the gate itself reported —
 * the exact command or path that will run — not this card's own reading of
 * the arguments, so what you approve is what runs.
 */
function PermissionBox({ request, onPermission, answering, place }: { request: PermissionRequest; onPermission: ToolCardProps["onPermission"]; answering: boolean | undefined; place: string | undefined }) {
  // Remember which question was answered: if the card is reused for a later
  // question, its buttons must be live again.
  const [answered, setAnswered] = useState<string | null>(null);
  // The buttons rest only while the answer is on its way. If it could not be sent (no connection) or was
  // refused, the question is still open and must be answerable again.
  const sent = answered === request.requestId && (answering ?? true);
  const prompt = permissionPrompt(request);
  return (
    <div className="ask" role="group" aria-label="Permission needed">
      {place !== undefined && place !== "" && <p className="ask-place">{place}</p>}
      <p className="ask-question">{prompt.question}</p>
      {prompt.subjects.length > 1 ? (
        <ol className="ask-subjects">
          {prompt.subjects.map((subject, index) => (
            <li key={index}>
              <pre className="ask-subject">{subject}</pre>
            </li>
          ))}
        </ol>
      ) : (
        <pre className="ask-subject">{prompt.subject}</pre>
      )}
      {prompt.note !== "" && <p className="ask-note">{prompt.note}</p>}
      <div className="ask-buttons">
        {prompt.choices.map(({ choice, label }) => (
          <button
            key={choice}
            type="button"
            className={`ask-button ask-${choice}`}
            disabled={sent || !onPermission}
            onClick={() => {
              setAnswered(request.requestId);
              onPermission?.(request.requestId, choice);
            }}
          >
            {label}
            {KEY_HINT[choice] !== "" && <kbd className="ask-key">{KEY_HINT[choice]}</kbd>}
          </button>
        ))}
      </div>
    </div>
  );
}

/** The file change a call makes, if it is one: the exact patch once known, else what the arguments propose. */
function changeRows(kind: string, args: unknown, run: ToolRun | undefined): DiffRow[] | null {
  const a = (typeof args === "object" && args !== null ? args : {}) as { edits?: unknown; content?: unknown };
  if (run?.patch !== undefined) {
    const parsed = parseUnifiedPatch(run.patch);
    if (parsed) return parsed;
  }
  if (kind === "edit") return previewEdits(a.edits);
  if (kind === "write" && typeof a.content === "string") return newFileRows(a.content);
  return null;
}

function Diff({ rows }: { rows: DiffRow[] }) {
  const [open, setOpen] = useState(false);
  const shown = open ? rows : rows.slice(0, DIFF_PREVIEW_ROWS);
  const hidden = rows.length - shown.length;
  // Draw only the line-number columns that have numbers: both for a patch,
  // one for a new file, none for a proposal that has not touched the file yet.
  const hasOld = rows.some((row) => row.kind !== "gap" && row.oldLine !== undefined);
  const hasNew = rows.some((row) => row.kind !== "gap" && row.newLine !== undefined);
  return (
    <div className="diff-wrap">
      <div className={`diff${hasOld || hasNew ? " numbered" : ""}`} role="table" aria-label="File changes">
        {shown.map((row, index) =>
          row.kind === "gap" ? (
            <div key={index} className="diff-row gap" role="row">
              <span role="cell">⋯</span>
            </div>
          ) : (
            <div key={index} className={`diff-row ${row.kind}`} role="row">
              {hasOld && (
                <span className="ln" role="cell">
                  {row.oldLine ?? ""}
                </span>
              )}
              {hasNew && (
                <span className="ln" role="cell">
                  {row.newLine ?? ""}
                </span>
              )}
              <span className="sign" role="cell">
                {row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "}
              </span>
              <span className="code" role="cell">
                {row.text}
              </span>
            </div>
          ),
        )}
      </div>
      {(hidden > 0 || open) && rows.length > DIFF_PREVIEW_ROWS && (
        <button type="button" className="link" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? "Show less" : `Show ${hidden} more ${plural(hidden, "line")}`}
        </button>
      )}
    </div>
  );
}

interface OutputProps {
  text: string;
  limit: number;
  keep: "head" | "tail";
  tone?: "error";
  /** Finds the file a line names, for tools whose output is a list of files. */
  linkFor?: ((line: string) => LineLink | null) | undefined;
  onOpenFile?: ((target: ReaderTarget) => void) | undefined;
}

/** One output line, with the file it names (if any) made clickable. */
function OutputLine({ line, link, onOpenFile }: { line: string; link: LineLink | null; onOpenFile: (target: ReaderTarget) => void }) {
  if (!link) return <LinkedText text={line} />;
  return (
    <>
      {line.slice(0, link.start)}
      <button type="button" className="filelink" title="Open in the reader" onClick={() => onOpenFile(link.target)}>
        {line.slice(link.start, link.end)}
      </button>
      {line.slice(link.end)}
    </>
  );
}

function Output({ text, limit, keep, tone, linkFor, onOpenFile }: OutputProps) {
  const [open, setOpen] = useState(false);
  const total = splitLines(text).length;
  const view = open ? { lines: splitLines(text), hidden: 0 } : excerpt(text, limit, keep);
  const collapsible = total > limit;
  return (
    <div className="output-wrap">
      {!open && view.hidden > 0 && keep === "tail" && view.lines.length > 0 && (
        <div className="output-more">
          ⋯ {view.hidden} earlier {plural(view.hidden, "line")}
        </div>
      )}
      {view.lines.length > 0 && (
        <pre className={`output${tone === "error" ? " output-error" : ""}${open ? " open" : ""}`}>
          {linkFor && onOpenFile
            ? view.lines.map((line, index) => (
                <span key={index}>
                  <OutputLine line={line} link={linkFor(line)} onOpenFile={onOpenFile} />
                  {index < view.lines.length - 1 ? "\n" : ""}
                </span>
              ))
            : view.lines.map((line, index) => (
                <span key={index}>
                  <LinkedText text={line} />
                  {index < view.lines.length - 1 ? "\n" : ""}
                </span>
              ))}
        </pre>
      )}
      {collapsible && (
        <button type="button" className="link" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? "Show less" : limit === 0 ? `Show ${total} ${plural(total, "line")}` : `Show all ${total} lines`}
        </button>
      )}
    </div>
  );
}
