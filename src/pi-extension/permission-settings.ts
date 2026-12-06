/**
 * What the user has settled about permissions, kept between runs: the mode of
 * each project, and the internet commands they said to always allow.
 *
 * One JSON file in Pi Desk's own settings folder, outside every project. The
 * server is the only writer (the header's switch, an "always allow" answer).
 * The permission gate, inside Pi, reads it before every tool call, which is
 * how a change of mode takes effect in the middle of a run. This is the same
 * arrangement as the list of added folders (`folder-list.ts`), and for the
 * same reason: Pi gives an extension no way to be told something from
 * outside.
 *
 * The folder is sealed: no file tool may touch it, and commands that run
 * without asking cannot write to it (`sandbox.ts`). Otherwise the agent could
 * give itself permissions.
 *
 * Reading fails closed. A missing or damaged file means "ask every time, and
 * nothing is saved".
 */
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isPermissionMode } from "../shared/permission-wire.ts";
import type { PermissionMode, RuleScope } from "../shared/permission-wire.ts";

export const PERMISSIONS_FILE_ENV = "PI_DESK_PERMISSIONS_FILE";

/**
 * Where the file is kept, given Pi Desk's settings folder.
 *
 * In a folder of its own, because the folder that holds it is sealed whole.
 * Pi Desk's settings folder also holds the conversations that have no project
 * folder; with the file directly in it, Pi could not read or write in the
 * folder such a conversation runs in.
 */
export function permissionsFileIn(stateDir: string): string {
  return join(stateDir, "permissions", "permissions.json");
}

export const MAX_RULES = 200;
export const MAX_RULE_CHARS = 4000;

/** The settings as they apply to one project. */
export interface PermissionSettings {
  mode: PermissionMode;
  /** The mode a project starts in when nothing was chosen for it. */
  defaultMode: PermissionMode;
  /** Internet commands always allowed in this project (see `internet.ts` for what a rule is). */
  projectRules: string[];
  /** The same, for every project. */
  globalRules: string[];
  /** May the reading tools leave the thread's folders (see `policy.ts`, rule 3a)? One switch for every project. Off unless chosen. */
  readAnywhere: boolean;
}

export const NO_SETTINGS: PermissionSettings = { mode: "ask", defaultMode: "ask", projectRules: [], globalRules: [], readAnywhere: false };

interface StoredProject {
  mode?: PermissionMode;
  internet: string[];
}
interface Stored {
  readAnywhere: boolean;
  defaultMode: PermissionMode;
  internet: string[];
  projects: Record<string, StoredProject>;
}

/** A project is known by where its folder really is. */
export function projectKey(projectDir: string): string {
  try {
    return realpathSync(projectDir);
  } catch {
    return projectDir;
  }
}

/** Read the settings for `projectDir`. Never throws. */
export function readPermissionSettings(file: string | undefined, projectDir: string): PermissionSettings {
  if (file === undefined || file === "") return NO_SETTINGS;
  const stored = load(file);
  const project = Object.hasOwn(stored.projects, projectKey(projectDir)) ? stored.projects[projectKey(projectDir)] : undefined;
  return { mode: project?.mode ?? stored.defaultMode, defaultMode: stored.defaultMode, projectRules: project?.internet ?? [], globalRules: stored.internet, readAnywhere: stored.readAnywhere };
}

export type SettingsChange =
  | { type: "mode"; mode: PermissionMode }
  | { type: "default_mode"; mode: PermissionMode }
  | { type: "read_anywhere"; on: boolean }
  | { type: "add_rules"; scope: RuleScope; rules: readonly string[] }
  | { type: "remove_rule"; scope: RuleScope; rule: string };

/** Apply one change for `projectDir` and return the settings as they now are. */
export function changePermissionSettings(file: string, projectDir: string, change: SettingsChange): PermissionSettings {
  const stored = load(file);
  const key = projectKey(projectDir);
  const project: StoredProject = Object.hasOwn(stored.projects, key) ? (stored.projects[key] as StoredProject) : { internet: [] };
  const inScope = (scope: RuleScope) => (scope === "project" ? project.internet : stored.internet);
  switch (change.type) {
    case "mode":
      project.mode = change.mode;
      break;
    case "default_mode":
      stored.defaultMode = change.mode;
      break;
    case "read_anywhere":
      stored.readAnywhere = change.on;
      break;
    case "add_rules": {
      const list = inScope(change.scope);
      for (const rule of change.rules) {
        if (isRule(rule) && !list.includes(rule) && list.length < MAX_RULES) list.push(rule);
      }
      break;
    }
    case "remove_rule": {
      const list = inScope(change.scope);
      const at = list.indexOf(change.rule);
      if (at !== -1) list.splice(at, 1);
      break;
    }
  }
  stored.projects[key] = project;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.next`;
  writeFileSync(next, `${JSON.stringify({ version: 1, ...stored }, null, 1)}\n`, { mode: 0o600 });
  renameSync(next, file);
  return readPermissionSettings(file, projectDir);
}

const isRule = (value: unknown): value is string => typeof value === "string" && value.trim() !== "" && value.length <= MAX_RULE_CHARS;
const rulesOf = (value: unknown): string[] => (Array.isArray(value) ? [...new Set(value.filter(isRule))].slice(0, MAX_RULES) : []);

function load(file: string): Stored {
  const empty: Stored = { readAnywhere: false, defaultMode: "ask", internet: [], projects: {} };
  try {
    const data: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof data !== "object" || data === null || Array.isArray(data)) return empty;
    const record = data as Record<string, unknown>;
    const projects: Record<string, StoredProject> = {};
    const raw = record["projects"];
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      for (const [dir, value] of Object.entries(raw)) {
        if (typeof value !== "object" || value === null) continue;
        const entry = value as Record<string, unknown>;
        projects[dir] = { ...(isPermissionMode(entry["mode"]) ? { mode: entry["mode"] } : {}), internet: rulesOf(entry["internet"]) };
      }
    }
    // Only an explicit `true` opens reading up: a damaged file must not.
    return { readAnywhere: record["readAnywhere"] === true, defaultMode: isPermissionMode(record["defaultMode"]) ? record["defaultMode"] : "ask", internet: rulesOf(record["internet"]), projects };
  } catch {
    return empty;
  }
}
