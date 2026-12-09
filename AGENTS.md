# Pi Desk: agent notes

## Pushing main

Commit and merge to local `main` freely, but do not push `main` to `origin`.
`scripts/sync-main.sh` pushes it twice a day (13:00 and 21:00, launchd job
`com.pi-desk.sync-main`), so CI runs on a batch of commits rather than
on each one. It only fast-forwards; if `origin/main` moved, it skips, posts a
notification, and the merge is done by hand. Log: `~/.config/pi-desk/logs/sync-main.log`.

Push now, out of schedule, only when the user asks: `bash scripts/sync-main.sh`.
