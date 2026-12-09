#!/bin/bash
# Push local main to origin. Run twice a day by launchd
# (~/Library/LaunchAgents/com.pi-desk.sync-main.plist), so CI runs
# on a day's batch of commits instead of on every one. Commit to local main
# freely in between; do not push main by hand.
#
# It only fast-forwards: if origin/main has commits local main lacks, it
# pushes nothing and posts a notification, and you merge by hand.
set -euo pipefail

REPO="${PI_DESK_REPO:-$HOME/pi-desk}"
cd "$REPO"
stamp() { date '+%Y-%m-%d %H:%M:%S'; }
notify() { osascript -e "display notification \"$1\" with title \"Pi Desk main sync\"" >/dev/null 2>&1 || true; }

git fetch --quiet origin main
local_sha=$(git rev-parse main)
remote_sha=$(git rev-parse origin/main)

if [ "$local_sha" = "$remote_sha" ]; then
  echo "$(stamp) up to date ($local_sha)"
  exit 0
fi
if ! git merge-base --is-ancestor origin/main main; then
  echo "$(stamp) skipped: origin/main has commits local main lacks"
  notify "Skipped: origin/main moved. Merge it into local main by hand."
  exit 1
fi

count=$(git rev-list --count origin/main..main)
if git push --quiet origin main:main; then
  echo "$(stamp) pushed $count commit(s): ${remote_sha:0:7}..${local_sha:0:7}"
else
  echo "$(stamp) push failed"
  notify "Push of local main failed. See ~/.config/pi-desk/logs/sync-main.log"
  exit 1
fi
