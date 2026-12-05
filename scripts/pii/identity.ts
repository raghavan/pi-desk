/**
 * Who and where this is, read from the machine at check time: the literals
 * that would identify you if they ended up in a published file. Nothing here
 * is stored; the list is rebuilt on every run and exists only in memory.
 */
import { execFileSync } from "node:child_process";
import { homedir, hostname, userInfo } from "node:os";
import type { IdentityTerm } from "./rules.ts";

/** Factory and placeholder names: "Mac", "MacBook-Pro", "MacBook-Air-2", "localhost", "ubuntu" … */
export const GENERIC_COMPUTER_NAME = /^(?:(?:i?mac(?:book)?|mac)(?:[- ]?(?:pro|air|mini|studio))?(?:-\d+)?|localhost|ubuntu|debian|fedora|desktop|laptop|computer|pc|workstation)$/i;

function git(args: string[]): string {
  try {
    return execFileSync("git", args, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return ""; // not set, or no git: nothing to add
  }
}

export function collectIdentity(): IdentityTerm[] {
  const terms = new Map<string, string>();
  const add = (term: string, what: string) => {
    const clean = term.trim();
    if (clean.length >= 3 && !terms.has(clean.toLowerCase())) terms.set(clean.toLowerCase(), what);
  };

  add(userInfo().username, "your user name on this computer");
  add(homedir(), "your home folder");
  // A computer named after its owner identifies them; one left at its factory name ("Mac") identifies nobody,
  // and that word is in every other sentence about this app.
  const computer = hostname().replace(/\.(local|lan|home)$/i, "");
  if (!GENERIC_COMPUTER_NAME.test(computer)) add(computer, "this computer's name");

  // Both the setting in force here and the global one: a repository may use a
  // public address while your personal one is still what must not leak.
  for (const scope of [[], ["--global"]]) {
    const email = git(["config", ...scope, "--get", "user.email"]);
    if (email !== "" && !/@users\.noreply\.github\.com$/i.test(email)) {
      add(email, "your git email address");
      add(email.slice(0, email.indexOf("@")), "the name part of your git email address");
    }
    const name = git(["config", ...scope, "--get", "user.name"]);
    add(name, "your git name");
    for (const part of name.split(/\s+/)) if (part.length >= 4) add(part, "part of your git name");
  }
  return [...terms].map(([term, what]) => ({ term, what }));
}
