import { NO_FOLDER_PROJECT, isKbProject, slugify } from "../../shared/hub.ts";
import type { MemoryChoice, MemoryPlaces } from "../../shared/hub.ts";
import { tildePath } from "../view-model/hub.ts";

/** What is chosen in the picker. */
export interface MemoryValue {
  /** `default`: the project the thread would get anyway. `existing`: `project` names one. `new`: `project` is a name as typed. */
  mode: "default" | "existing" | "new";
  project: string;
  /** An existing work folder of the project, or null for a new one. */
  topic: string | null;
}

export const DEFAULT_MEMORY: MemoryValue = { mode: "default", project: "", topic: null };

/** The project a value stands for, or "" while a new project has no usable name yet. */
export function memoryProject(value: MemoryValue, defaultProject: string): string {
  if (value.mode === "default") return defaultProject;
  if (value.mode === "existing") return value.project;
  const named = slugify(value.project, "");
  // "conversations" is where threads of no project are kept, each closed to the others: not a project to join.
  return isKbProject(named) && named !== NO_FOLDER_PROJECT ? named : "";
}

/** What is sent to the server, or null while the choice is not complete. */
export function memoryChoice(value: MemoryValue, defaultProject: string): MemoryChoice | null {
  const project = memoryProject(value, defaultProject);
  if (project === "") return null;
  return value.topic === null ? { project } : { project, topic: value.topic };
}

/** Not a name a project can have. */
const NEW = "+new";

export interface MemoryPickerProps {
  /** Null while the knowledge base is being read. */
  places: MemoryPlaces | null;
  kbRoot: string;
  defaultProject: string;
  /** What the default is called in the list: "reader (this workspace)". */
  defaultLabel: string;
  /** What a new work folder will be called, as far as that is known. */
  newTopic: string;
  value: MemoryValue;
  onChange: (value: MemoryValue) => void;
}

/**
 * Where a thread's memory is kept in the knowledge base: a project (one that
 * is there, or a new one) and, in it, a work folder (one that is there, or a
 * new one named after the thread). Names only: the page never names a path.
 */
export function MemoryPicker({ places, kbRoot, defaultProject, defaultLabel, newTopic, value, onChange }: MemoryPickerProps) {
  const project = memoryProject(value, defaultProject);
  const others = (places?.projects ?? []).filter((p) => p.name !== defaultProject);
  const topics = places?.projects.find((p) => p.name === project)?.topics ?? [];
  const isNewProject = project !== "" && places !== null && !places.projects.some((p) => p.name === project);
  return (
    <div className="memory-picker">
      <div className="dialog-row">
        <label className="field">
          <span>Project in the knowledge base</span>
          <select
            value={value.mode === "default" ? "" : value.mode === "new" ? NEW : value.project}
            onChange={(event) => {
              const chosen = event.target.value;
              onChange(chosen === "" ? DEFAULT_MEMORY : chosen === NEW ? { mode: "new", project: "", topic: null } : { mode: "existing", project: chosen, topic: null });
            }}
          >
            <option value="">{defaultLabel}</option>
            {others.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}
              </option>
            ))}
            <option value={NEW}>New project…</option>
          </select>
        </label>
        {value.mode === "new" && (
          <label className="field">
            <span>Its name</span>
            <input autoFocus value={value.project} maxLength={64} placeholder="lowercase-with-hyphens"
              onChange={(event) => onChange({ mode: "new", project: event.target.value, topic: null })}
              onKeyDown={(event) => {
                // Enter confirms the name; it does not send the form the picker sits in (which would create the thread).
                if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) event.preventDefault();
              }}
            />
          </label>
        )}
        <label className="field">
          <span>Work folder</span>
          <select value={value.topic ?? ""} onChange={(event) => onChange({ ...value, topic: event.target.value === "" ? null : event.target.value })}>
            <option value="">A new folder for this thread</option>
            {topics.map((topic) => (
              <option key={topic} value={topic}>
                {topic}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="dialog-info">
        <span className="panel-sub">Notes, artifacts and snapshots of this thread are kept in</span>
        <span className="dialog-path">{project === "" ? "Give the new project a name." : `${tildePath(kbRoot)}/projects/${project}/work/${value.topic ?? newTopic}/`}</span>
        {project !== "" && (
          <span className="panel-sub">
            {project === NO_FOLDER_PROJECT
              ? "Pi may read and write in that folder, and nothing else in the knowledge base."
              : `Pi may write in that folder only, and read the rest of projects/${project}${isNewProject ? ", which is made with it" : ""}.`}
          </span>
        )}
      </div>
    </div>
  );
}
