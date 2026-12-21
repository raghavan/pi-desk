# Pi Desk: agent notes

## Before recommending a new idea

Pi Desk is deliberately dumb. Read the README's "Pi Desk Is Deliberately Dumb" and
"Core Philosophy - Flow" sections first, then put the idea through this filter:

1. **Does Pi Desk guess, predict or remember for the user?** Then drop it. The intelligence
   belongs to the model, the execution to Pi, the imagination to the user. Pi Desk is a window to observe them.
2. **Does it help the programmer stay in flow?** If not, drop it.
3. **Is what it saves worth the state and code it adds?** Saving one keypress does not
   justify a new field on every thread, a new message type and new tests.
4. **Is it predictable?** The user should know what the window will do without remembering past choices.

If an idea fails any of these, recommend the plain behaviour instead, or nothing at all.
Example: rejected remembering the artifacts panel's open state per thread (it fails 1, 3 and 4).
The panel starts closed and opens when asked.

## Checks

After any code change, run `npm run typecheck && npm test` and fix what fails before
saying you are done. While iterating, `npx vitest run test/<file>.test.ts` runs one file;
the full run is still the last step. A behaviour change or a bug fix also needs a test
that would have failed before it. In the final answer, say what you ran and its result.
The verify gate (`src/pi-extension/verify-gate.ts`) sends a prompt back if code changed
and no check ran after.

## Branches and shipping

- `dev` is the private integration branch. It never leaves this Mac.
- A thread that changes code works in its own worktree on `thread/<name>`, started from `dev`
  with `npm run thread <name>` before the first edit (a fork keeps its parent's worktree: find it
  in the conversation, or with `git worktree list`). Never edit files in `~/pi-desk` itself: its
  pre-commit hook refuses any commit on `dev` but a merge, and the daily check reports
  uncommitted changes left there or in a worktree, and `thread/*` branches not merged into `dev`.
  Archiving a thread does not merge it: merge first. Merge it into `dev` as soon as its checks pass on
  the merged result, without waiting to be asked: finished work should reach `dev` quickly.
  Merge, run `npm run typecheck && npm test` in `~/pi-desk`, and undo the merge if they fail.
  About 21 tests nest `sandbox-exec`, which fails in the agent sandbox; run the tests as
  `PI_DESK_LOGINS=1 sh -c 'cd ~/pi-desk && npm test'` (the prefix must start the command).
- The owner's Pi Desk runs from `~/pi-desk` on `dev`. After a merge, it runs the new code once the owner
  presses View → Restart Pi Desk (⇧⌘R), which also installs changed packages and rebuilds the UI.
  Tell the owner to restart; never restart or quit the app yourself: it would stop this run.
- Never commit to `main` and never push `dev`, `thread/*` or `main`. The public `main` gets only
  the one snapshot commit per ship made by `npm run ship` (`scripts/ship.ts`), which a scheduled
  job on the owner's Mac runs.
  The git hooks enforce this (`scripts/git-guard.ts`).
