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

## Pushing main

Commit and merge to local `main` freely, but do not push `main` to `origin`.
The owner pushes it. Push only when the user asks, and ask them how.
