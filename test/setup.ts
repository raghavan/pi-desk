/** Tests create disposable repositories and permission stores. Never inherit a caller's
 * Git hook/worktree routing or a live Pi Desk session's authority. Vitest runs this
 * in each worker before importing a test, including when invoked by pre-push. */
for (const name of Object.keys(process.env)) {
  if (name.startsWith("GIT_") || name.startsWith("PI_DESK_")) delete process.env[name];
}

// Every test file gets a temp folder of its own, removed when the file is done: the suite makes
// thousands of scratch folders, and left in the system's temp folder they pile up for good.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-test-")));
process.env["TMPDIR"] = scratch;
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
