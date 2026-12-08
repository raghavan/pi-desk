/** Private RPC dialog channel between the trusted extension and its owning host. No HTTP endpoint. */
export const THREAD_TOOLS = ["list_projects", "start_thread"] as const;
export const THREAD_TOOLS_ENV = "PI_DESK_THREAD_TOOLS";
export const THREAD_REQUEST_PREFIX = "pi-desk/threads/1 ";
export type ThreadToolRequest =
  | { action: "list" }
  | { action: "start"; project: string; title: string; folder?: string; message?: string; open: boolean };

export function parseThreadToolRequest(value: unknown): ThreadToolRequest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.action === "list" && Object.keys(v).length === 1) return { action: "list" };
  if (v.action !== "start" || Object.keys(v).some((k) => !["action", "project", "title", "folder", "message", "open"].includes(k))) return null;
  const text = (x: unknown, max: number) => typeof x === "string" && x.trim().length > 0 && x.length <= max && !x.includes("\0");
  if (!text(v.project, 200) || !text(v.title, 160) || typeof v.open !== "boolean") return null;
  if (v.folder !== undefined && !text(v.folder, 4096)) return null;
  if (v.message !== undefined && !text(v.message, 16000)) return null;
  return v as ThreadToolRequest;
}

export function decodeThreadToolRequest(title: string): ThreadToolRequest | null {
  if (!title.startsWith(THREAD_REQUEST_PREFIX) || title.length > 22000) return null;
  try { return parseThreadToolRequest(JSON.parse(title.slice(THREAD_REQUEST_PREFIX.length))); } catch { return null; }
}
