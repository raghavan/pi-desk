import { useEffect, useState } from "react";
import { uploadPage } from "../net/upload.ts";
import { ArtifactPage } from "./Artifacts.tsx";

type Served = { status: "loading" } | { status: "ready"; url: string } | { status: "error"; message: string };

/**
 * An `.html` file open in the reader, drawn as the page it is. The reader
 * already has its text; the server is handed that text back and serves it
 * from an address of its own, locked down like an `.html` artifact (see
 * `page-store.ts`), so the page runs only its own scripts and loads nothing.
 */
export function HtmlPreview({ text, title }: { text: string; title: string }) {
  const [served, setServed] = useState<Served>({ status: "loading" });
  useEffect(() => {
    let alive = true;
    setServed({ status: "loading" });
    uploadPage(text).then(
      (url) => alive && setServed({ status: "ready", url }),
      (err: Error) => alive && setServed({ status: "error", message: err.message }),
    );
    return () => {
      alive = false;
    };
  }, [text]);

  if (served.status === "loading") return <p className="reader-note">Opening…</p>;
  if (served.status === "error") return <p className="reader-note reader-error">{served.message}</p>;
  return (
    <div className="reader-page" aria-label="Page preview">
      <ArtifactPage key={served.url} src={served.url} title={title} />
    </div>
  );
}
