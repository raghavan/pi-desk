/** Only hand note opens to Obsidian, never commands such as new or plugin actions. */
export function isObsidianNoteLink(url: string): boolean {
  if (!/^obsidian:\/\/open\/?\?/i.test(url)) return false;
  const params = new URL(url).searchParams;
  return Boolean(params.get("file")?.trim() || params.get("path")?.trim());
}
