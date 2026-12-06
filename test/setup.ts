/** Tests create disposable repositories and permission stores. Never inherit a caller's
 * Git hook/worktree routing or a live Pi Desk session's authority. Vitest runs this
 * in each worker before importing a test, including when invoked by pre-push. */
for (const name of Object.keys(process.env)) {
  if (name.startsWith("GIT_") || name.startsWith("PI_DESK_")) delete process.env[name];
}
