import { memo } from "react";
import type { ReactNode } from "react";
import { marked } from "marked";
import type { Token, Tokens } from "marked";
import type { ReaderTarget } from "../state/reader-reducer.ts";
import { linkifyText, parseRef, resolveRef } from "../view-model/linkify.ts";
import { useFileLinks } from "../view-model/file-links.ts";
import type { FileIndex } from "../view-model/linkify.ts";
import { CopyButton } from "./CopyButton.tsx";

interface Context {
  fileIndex: FileIndex | null;
  onOpenFile: (target: ReaderTarget) => void;
}

/**
 * Pi's replies are Markdown. This draws them.
 *
 * `marked` is used only to *parse* (its lexer turns text into a tree of
 * tokens). The tree is then turned into React elements here, one known token
 * type at a time. No HTML string is ever built or injected, so text from the
 * model cannot become markup: a `<script>` in a reply is shown as the
 * characters it is. A token type this does not know is shown as its raw text.
 *
 * Java analogy: parsing to an AST with a library, then walking it with your
 * own visitor, instead of letting the library write to the response stream.
 */
export const Markdown = memo(function Markdown({ text, fileIndex: givenIndex, onOpenFile: givenOpen }: { text: string; fileIndex?: FileIndex | null | undefined; onOpenFile?: ((target: ReaderTarget) => void) | undefined }) {
  // Where no file list or opener is handed in (the context view, an artifact), the window's own are used.
  const links = useFileLinks();
  const fileIndex = givenIndex ?? links.index;
  const onOpenFile = givenOpen ?? links.open;
  // While a reply streams, this runs once per delta on the text so far. An
  // unfinished construct (a code fence not closed yet) parses as what it is so far.
  const tokens = marked.lexer(text);
  return <div className="md">{blocks(tokens, { fileIndex, onOpenFile })}</div>;
});

function blocks(tokens: readonly Token[], ctx: Context): ReactNode[] {
  return tokens.map((token, key) => block(token as Tokens.Generic, key, ctx));
}

function block(token: Tokens.Generic, key: number, ctx: Context): ReactNode {
  switch (token.type) {
    case "space":
      return null;
    case "paragraph":
      return <p key={key}>{inline(token.tokens ?? [], ctx)}</p>;
    case "heading": {
      // A reply is not a page: keep headings modest, three sizes at most.
      const Tag = (["h3", "h4", "h5"] as const)[Math.min((token as Tokens.Heading).depth, 3) - 1] ?? "h5";
      return <Tag key={key}>{inline(token.tokens ?? [], ctx)}</Tag>;
    }
    case "code": {
      const code = token as Tokens.Code;
      // The bar sits outside the <pre>, so it stays in place while a long line scrolls.
      return (
        <div key={key} className="md-codeblock">
          <div className="md-code-bar">
            {code.lang ? <span className="md-lang">{code.lang}</span> : null}
            <CopyButton text={code.text} label="Copy code" />
          </div>
          <pre className="md-code">
            <code>{code.text}</code>
          </pre>
        </div>
      );
    }
    case "blockquote":
      return <blockquote key={key}>{blocks(token.tokens ?? [], ctx)}</blockquote>;
    case "list": {
      const list = token as Tokens.List;
      const items = list.items.map((item, index) => (
        <li key={index}>
          {item.task ? <input type="checkbox" checked={item.checked === true} readOnly disabled aria-label={item.checked ? "done" : "not done"} /> : null}
          {listItem(item.tokens, ctx)}
        </li>
      ));
      return list.ordered ? (
        <ol key={key} start={typeof list.start === "number" ? list.start : 1}>
          {items}
        </ol>
      ) : (
        <ul key={key}>{items}</ul>
      );
    }
    case "table": {
      const table = token as Tokens.Table;
      return (
        <div key={key} className="md-table">
          <table>
            <thead>
              <tr>
                {table.header.map((cell, index) => (
                  <th key={index}>{inline(cell.tokens, ctx)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td key={c}>{inline(cell.tokens, ctx)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    case "hr":
      return <hr key={key} />;
    case "text":
      // A bare line of text at block level (inside a tight list item, for one).
      return <span key={key}>{token.tokens ? inline(token.tokens, ctx) : linked(token.text ?? "", ctx)}</span>;
    default:
      // "html" and anything newer than this code: the characters as written, never as markup.
      return <p key={key}>{token.raw}</p>;
  }
}

/** A list item's content: tight lists hold bare text, loose ones hold paragraphs. */
function listItem(tokens: readonly Token[], ctx: Context): ReactNode[] {
  // A task item's "[x]" is drawn as the checkbox in front of it (see "list" above), not as text.
  return tokens.filter((token) => token.type !== "checkbox").map((token, key) => (token.type === "text" ? <span key={key}>{(token as Tokens.Text).tokens ? inline((token as Tokens.Text).tokens ?? [], ctx) : linked((token as Tokens.Text).text, ctx)}</span> : block(token as Tokens.Generic, key, ctx)));
}

function inline(tokens: readonly Token[], ctx: Context): ReactNode[] {
  return tokens.map((token, key) => {
    const t = token as Tokens.Generic;
    switch (t.type) {
      case "text":
      case "escape":
        return t.tokens ? <span key={key}>{inline(t.tokens, ctx)}</span> : <span key={key}>{linked(t.text ?? "", ctx)}</span>;
      case "strong":
        return <strong key={key}>{inline(t.tokens ?? [], ctx)}</strong>;
      case "em":
        return <em key={key}>{inline(t.tokens ?? [], ctx)}</em>;
      case "del":
        return <del key={key}>{inline(t.tokens ?? [], ctx)}</del>;
      case "codespan":
        return codeSpan(t.text ?? "", key, ctx);
      case "br":
        return <br key={key} />;
      case "link": {
        const link = t as Tokens.Link;
        // Only ordinary web and mail addresses become links; "javascript:" and the like stay text.
        return /^(https?:|mailto:)/i.test(link.href) ? (
          <a key={key} href={link.href} target="_blank" rel="noreferrer noopener" title={link.href}>
            {inline(link.tokens, ctx)}
          </a>
        ) : (
          <span key={key}>{inline(link.tokens, ctx)}</span>
        );
      }
      case "image":
        return <span key={key}>[image: {(t as Tokens.Image).text || (t as Tokens.Image).href}]</span>;
      default:
        return <span key={key}>{t.raw}</span>;
    }
  });
}

/** `code` — and when it names a file (of the project, or by its full path), a link to it. Pi usually writes file names this way. */
function codeSpan(text: string, key: number, ctx: Context): ReactNode {
  {
    const { written, line, column } = parseRef(text.trim());
    const path = resolveRef(written, ctx.fileIndex);
    if (path !== null) {
      const target: ReaderTarget = { path, ...(line !== undefined ? { line } : {}), ...(column !== undefined ? { column } : {}) };
      return (
        <button key={key} type="button" className="filelink md-codelink" title="Open in the reader" onClick={() => ctx.onOpenFile(target)}>
          <code>{text}</code>
        </button>
      );
    }
  }
  return <code key={key}>{text}</code>;
}

/** Plain text, with the file names in it made into links. */
function linked(text: string, ctx: Context): ReactNode[] {
  return linkifyText(text, ctx.fileIndex).map((segment, key) =>
    typeof segment === "string" ? (
      segment
    ) : (
      <button key={key} type="button" className="filelink" title="Open in the reader" onClick={() => ctx.onOpenFile(segment.target)}>
        {segment.text}
      </button>
    ),
  );
}
