import { createElement, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { marked } from "marked";
import type { Connection } from "../net/connection.ts";
import type { ReaderTarget } from "../state/reader-reducer.ts";

// Rebuild inert parsed HTML as React nodes. Never insert document HTML into the
// live DOM, and never copy arbitrary attributes (events, style, srcdoc, etc.).
const allowed = new Set("p div span h1 h2 h3 h4 h5 h6 br hr strong b em i del s blockquote pre code ul ol li table thead tbody tfoot tr th td details summary kbd sup sub a img".split(" "));
const dropped = new Set("script style iframe object embed svg math form input button textarea select link meta base audio video source".split(" "));

export function previewLink(raw: string, path: string): { kind: "anchor" | "external" | "file"; value: string } | null {
  if (raw.startsWith("#")) return { kind: "anchor", value: raw.slice(1) };
  if (/^https?:\/\//i.test(raw)) return { kind: "external", value: raw };
  if (/^[a-z][a-z\d+.-]*:/i.test(raw) || raw.startsWith("//") || /[\u0000-\u0020\\]/.test(raw)) return null;
  try {
    const url = new URL(raw, `file://${path}`);
    if (url.protocol !== "file:" || url.host) return null;
    return { kind: "file", value: decodeURIComponent(url.pathname) };
  } catch { return null; }
}

function LocalImage({ path, alt, width, height, ask }: { path: string; alt: string; width?: string | undefined; height?: string | undefined; ask: Connection["query"] }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setSrc(null);
    void ask({ type: "preview_image", path }).then((image) => {
      if (alive) setSrc(`/blob/${image.ref}`);
    }, () => {});
    return () => { alive = false; };
  }, [path, ask]);
  return src ? <img src={src} alt={alt} width={width} height={height} /> : <span title={path}>[Image: {alt || path}]</span>;
}

export function MarkdownPreview({ text, path, ask, onOpenFile }: { text: string; path: string; ask: Connection["query"]; onOpenFile: (target: ReaderTarget) => void }) {
  const nodes = useMemo(() => {
    const template = document.createElement("template");
    template.innerHTML = marked.parse(text, { async: false });
    let heading = 0;
    function draw(node: Node, key: number): ReactNode {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent;
      if (!(node instanceof HTMLElement)) return null;
      const tag = node.localName;
      if (dropped.has(tag)) return null;
      const children = Array.from(node.childNodes, draw);
      if (!allowed.has(tag)) return children;
      const props: Record<string, unknown> = { key };
      const id = node.getAttribute("id");
      if (id) props.id = `preview-${id}`;
      if (/^h[1-6]$/.test(tag) && !id) {
        const slug = (node.textContent ?? "").toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
        props.id = `preview-${slug || heading++}`;
      }
      const align = node.getAttribute("align");
      if (align && /^(left|center|right)$/.test(align)) props.style = { textAlign: align };
      if (tag === "a") {
        const link = previewLink(node.getAttribute("href") ?? "", path);
        if (!link) return <span key={key}>{children}</span>;
        if (link.kind === "external") {
          props.href = link.value;
          props.target = "_blank";
          props.rel = "noopener noreferrer";
        } else {
          props.href = link.kind === "anchor" ? `#preview-${link.value}` : "#";
          props.onClick = (event: React.MouseEvent) => {
            event.preventDefault();
            if (link.kind === "file") onOpenFile({ path: link.value });
            else document.getElementById(`preview-${link.value}`)?.scrollIntoView();
          };
        }
      }
      if (tag === "img") {
        const link = previewLink(node.getAttribute("src") ?? "", path);
        const alt = node.getAttribute("alt") ?? "";
        const dimension = (name: string) => {
          const value = node.getAttribute(name);
          return value && /^\d{1,4}$/.test(value) ? value : undefined;
        };
        if (link?.kind === "file") return <LocalImage key={`${key}:${link.value}`} path={link.value} alt={alt} width={dimension("width")} height={dimension("height")} ask={ask} />;
        // Remote images can track readers. Do not fetch them automatically.
        return <span key={key}>[External image: {alt}]</span>;
      }
      if (tag === "br" || tag === "hr") return createElement(tag, props);
      return createElement(tag, props, children);
    }
    return Array.from(template.content.childNodes, draw);
  }, [text, path, ask, onOpenFile]);
  return <div className="md markdown-document">{nodes}</div>;
}
