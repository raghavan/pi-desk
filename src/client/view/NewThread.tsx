import { useEffect, useMemo, useState } from "react";
import { folderName } from "../../shared/folders.ts";
import { NO_FOLDER_WORKSPACE, isBranchName, slugify } from "../../shared/hub.ts";
import type { FolderAccess, FolderFacts, HubState, NewThreadFolder } from "../../shared/hub.ts";
import type { Connection } from "../net/connection.ts";
import { suggestedBranch, tildePath } from "../view-model/hub.ts";

interface Choice {
  used: boolean;
  access: FolderAccess;
  /** A worktree of its own, or the folder as it is. */
  worktree: boolean;
  /** The branch as typed; empty means "the suggested one". */
  branch: string;
}

/**
 * The "new thread" dialog: a title, a workspace, and for each of the
 * workspace's folders whether the thread uses it, whether Pi may change it,
 * and whether it gets a worktree and branch of its own.
 */
export function NewThread({ hub, connection, workspaceId, onClose }: { hub: HubState; connection: Connection; workspaceId: string | undefined; onClose: (created: boolean) => void }) {
  const [title, setTitle] = useState("");
  const [chosenWorkspace, setChosenWorkspace] = useState(workspaceId ?? hub.workspaces[0]?.id ?? NO_FOLDER_WORKSPACE);
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [facts, setFacts] = useState<Record<string, FolderFacts>>({});
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [path, setPath] = useState<string | null>(null);

  const workspace = hub.workspaces.find((w) => w.id === chosenWorkspace);
  const folders = useMemo(() => workspace?.folders ?? [], [workspace]);

  // What each folder is (a repository or not) decides what can be offered for it.
  useEffect(() => {
    for (const folder of folders) {
      if (facts[folder]) continue;
      connection.query({ type: "folder_facts", path: folder }).then(
        (answer) => setFacts((known) => ({ ...known, [folder]: answer })),
        () => setFacts((known) => ({ ...known, [folder]: { path: folder, name: folderName(folder), repo: false, worktreeProblem: "Could not be examined, so it is used as it is." } })),
      );
    }
  }, [folders, facts, connection]);

  // The first folder is ticked to begin with: a thread nearly always works somewhere.
  const choice = (folder: string): Choice => choices[folder] ?? { used: folder === folders[0], access: folder === folders[0] ? "write" : "read", worktree: facts[folder]?.repo === true && folder === folders[0], branch: "" };
  const change = (folder: string, next: Partial<Choice>) => setChoices((all) => ({ ...all, [folder]: { ...choice(folder), ...next } }));

  const branchOf = (folder: string) => choice(folder).branch.trim() || suggestedBranch(title);
  const used = folders.filter((folder) => choice(folder).used);
  const wantsWorktree = (folder: string) => choice(folder).access === "write" && choice(folder).worktree && facts[folder]?.repo === true;
  const worktrees = used.filter(wantsWorktree);
  const problem =
    worktrees.length > 0 && title.trim() === ""
      ? "Give the thread a title: its worktree and branch are named after it."
      : (worktrees.map((folder) => (isBranchName(branchOf(folder)) ? "" : `"${branchOf(folder)}" cannot be used as a branch name.`)).find(Boolean) ?? "");

  const addTyped = () => {
    if (workspace && path !== null && path.trim() !== "") void connection.call({ kind: "add_workspace_folder", workspaceId: workspace.id, path: path.trim() }).catch((err: Error) => setError(err.message));
    setPath(null);
  };

  const writable = used.find((folder) => choice(folder).access === "write");
  const create = () => {
    if (problem !== "" || creating) return;
    const list: NewThreadFolder[] = used.map((folder) => ({ path: folder, access: choice(folder).access, ...(wantsWorktree(folder) ? { branch: branchOf(folder) } : {}) }));
    setCreating(true);
    setError("");
    connection.call({ kind: "create_thread", workspaceId: chosenWorkspace, title: title.trim(), folders: list }).then(() => onClose(true), (err: Error) => {
      setCreating(false);
      setError(err.message);
    });
  };

  return (
    <div className="quick-open" role="dialog" aria-label="New thread" onMouseDown={(event) => event.target === event.currentTarget && onClose(false)}>
      <form
        className="dialog"
        onSubmit={(event) => {
          event.preventDefault();
          create();
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            onClose(false);
          } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            create();
          }
        }}
      >
        <div className="dialog-head">
          <h1>New thread</h1>
          <kbd>⌘N</kbd>
        </div>
        <div className="dialog-row">
          <label className="field field-wide">
            <span>Title</span>
            <input autoFocus value={title} maxLength={120} placeholder="What this thread is for. Left empty, it is named after your first message." onChange={(event) => setTitle(event.target.value)} />
          </label>
          <label className="field">
            <span>Workspace</span>
            <select value={chosenWorkspace} onChange={(event) => setChosenWorkspace(event.target.value)}>
              {hub.workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
              {!hub.workspaces.some((w) => w.id === NO_FOLDER_WORKSPACE) && <option value={NO_FOLDER_WORKSPACE}>No folder</option>}
            </select>
          </label>
        </div>

        <fieldset className="dialog-folders">
          <legend>Folders this thread may use</legend>
          {folders.length === 0 && <p className="panel-note">{chosenWorkspace === NO_FOLDER_WORKSPACE ? "A thread without a folder. Folders can be added to it at any time, from its header." : "This workspace has no folder yet. Add one below."}</p>}
          {folders.map((folder) => {
            const c = choice(folder);
            const fact = facts[folder];
            return (
              <div key={folder} className={`dialog-folder${c.used ? " used" : ""}`}>
                <label className="dialog-folder-head">
                  <input type="checkbox" checked={c.used} onChange={(event) => change(folder, { used: event.target.checked })} />
                  <span className="dialog-folder-name">
                    {folderName(folder)} <span className="panel-sub">{tildePath(folder)}</span>
                    {fact?.branch !== undefined && <span className="panel-sub"> · on {fact.branch}</span>}
                  </span>
                  {c.used ? (
                    <select aria-label={`What Pi may do in ${folderName(folder)}`} value={c.access} onChange={(event) => change(folder, { access: event.target.value === "write" ? "write" : "read" })}>
                      <option value="write">read and write</option>
                      <option value="read">read only</option>
                    </select>
                  ) : (
                    <span className="panel-sub">not used</span>
                  )}
                </label>
                {c.used && c.access === "write" && fact && (
                  <div className="dialog-folder-more">
                    {fact.repo ? (
                      <>
                        <span className="segmented" role="group" aria-label={`How ${folderName(folder)} is used`}>
                          <button type="button" aria-pressed={c.worktree} className={c.worktree ? "current" : ""} onClick={() => change(folder, { worktree: true })}>
                            New worktree
                          </button>
                          <button type="button" aria-pressed={!c.worktree} className={c.worktree ? "" : "current"} onClick={() => change(folder, { worktree: false })}>
                            Use the folder as it is
                          </button>
                        </span>
                        {c.worktree && (
                          <label className="field field-inline">
                            <span>Branch</span>
                            <input value={c.branch} placeholder={suggestedBranch(title) || "feat/…"} aria-label={`Branch for ${folderName(folder)}`} onChange={(event) => change(folder, { branch: event.target.value })} />
                          </label>
                        )}
                        <p className="dialog-help">
                          {c.worktree
                            ? "A worktree is a second checkout of the same repository on its own branch, in a folder beside it. This thread and the others never touch the same files on disk."
                            : `Pi works in the folder itself, on whatever is checked out there${fact.branch !== undefined ? ` (${fact.branch})` : ""}. Another thread using it sees the same files.`}
                        </p>
                      </>
                    ) : (
                      <p className="dialog-help">{fact.worktreeProblem}</p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {workspace && workspace.id !== NO_FOLDER_WORKSPACE && path === null && (
            <button type="button" className="dialog-add" onClick={() => (hub.folderDialog ? void connection.call({ kind: "choose_workspace_folder", workspaceId: workspace.id }).catch((err: Error) => setError(err.message)) : setPath(""))}>
              + Add a folder to this workspace…
            </button>
          )}
          {workspace && path !== null && (
            <span className="dialog-row">
              <input
                autoFocus
                className="field-wide"
                value={path}
                placeholder="/full/path/to/a/folder"
                aria-label="Folder to add to this workspace"
                onChange={(event) => setPath(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.metaKey || event.ctrlKey) return;
                  event.preventDefault(); // Enter here adds the folder; it does not create the thread
                  addTyped();
                }}
              />
              <button type="button" className="btn btn-quiet" onClick={addTyped}>
                Add
              </button>
            </span>
          )}
        </fieldset>

        <div className="dialog-info">
          <span className="panel-sub">Artifacts and snapshots are saved to</span>
          <span className="dialog-path">
            {tildePath(hub.kbRoot)}/projects/{workspace?.kbProject ?? "conversations"}/work/{title.trim() === "" ? "<named after the thread>" : slugify(title)}/
          </span>
        </div>

        {error !== "" && (
          <p className="panel-note panel-error" role="alert">
            {error}
          </p>
        )}
        {problem !== "" && <p className="panel-note">{problem}</p>}
        <div className="dialog-foot">
          <span className="panel-sub dialog-foot-note">
            {used.length === 0 ? "Pi starts with no folder." : writable ? `Pi works in ${folderName(writable)}${used.length > 1 ? ` and may ${used.length === 2 ? "also use the other folder" : "also use the others"}` : ""}.` : "Pi may read these folders and change nothing in them."}
          </span>
          <button type="button" className="btn btn-quiet" onClick={() => onClose(false)}>
            Cancel
          </button>
          <button type="submit" className="btn btn-send" disabled={problem !== "" || creating}>
            {creating ? "Creating…" : "Create thread ⌘↵"}
          </button>
        </div>
      </form>
    </div>
  );
}
