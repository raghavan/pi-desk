/**
 * Bring the built page up to date before any test starts. The launcher builds a stale one itself, and the test that
 * runs the launcher (`startup.test.ts`) would do so while the one that opens the app (`app-shell.test.ts`) loads it.
 */
import { fileURLToPath } from "node:url";
import { runStep, staleSteps } from "../src/app/dev-refresh.ts";

export default async function setup(): Promise<void> {
  const root = fileURLToPath(new URL("..", import.meta.url));
  if (!staleSteps(root).includes("ui")) return;
  const built = await runStep("ui", root, process.execPath, false);
  if (!built.ok) throw new Error(`The UI could not be built:\n${built.output}`);
}
