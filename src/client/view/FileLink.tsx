import type { ReactNode } from "react";
import type { ReaderTarget } from "../state/reader-reducer.ts";
import { useFileLinks } from "../view-model/file-links.ts";
import { linkifyText } from "../view-model/linkify.ts";

/**
 * A file name that opens the file in the reader when clicked. The click does
 * not reach what the link sits in (a row that opens something else, say).
 */
export function FileLink({ target, children, className, title }: { target: ReaderTarget; children: ReactNode; className?: string; title?: string }) {
  const { open } = useFileLinks();
  return (
    <button
      type="button"
      className={`filelink${className ? ` ${className}` : ""}`}
      title={title ?? `Open ${target.path} in the reader`}
      onClick={(event) => {
        event.stopPropagation();
        open(target);
      }}
    >
      {children}
    </button>
  );
}

/** Plain text, with every file name in it (a project file, or a full path) made into a link to the reader. */
export function LinkedText({ text }: { text: string }) {
  const { index } = useFileLinks();
  return (
    <>
      {linkifyText(text, index).map((segment, key) =>
        typeof segment === "string" ? (
          segment
        ) : (
          <FileLink key={key} target={segment.target}>
            {segment.text}
          </FileLink>
        ),
      )}
    </>
  );
}
