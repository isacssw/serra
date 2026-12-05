#!/bin/bash
set -u
pid="$1"; target="$2"; staged="$3"; log="$4"; started="$5"; version="$6"
shift 6
# The rest are the arguments Serra was started with, so it opens again the same way.
relaunch() { if [ "$#" -gt 0 ]; then open -n "$target" --args "$@"; else open -n "$target"; fi; }
exec >>"$log" 2>&1
# One swap at a time: the app refuses to start another while this lock names a live helper.
lock="$(dirname "$log")/swap.lock"
echo "$$ $pid" > "$lock"
trap 'rm -f "$lock"' EXIT
echo "$(date) swap: waiting for $pid"
# Quitting can wait for a bot restart to finish, so allow it ten minutes.
for _ in $(seq 1 6000); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
if kill -0 "$pid" 2>/dev/null; then echo "Serra is still running; not replacing it"; exit 1; fi
previous="$target.previous"; incoming="$target.incoming"
rm -rf "$previous" "$started" "$incoming"
# Put the new app beside the old one first (a copy when the volumes differ), so the switch is two renames in a row.
if ! mv "$staged" "$incoming"; then echo "couldn't place the new app next to the old one"; rm -rf "$incoming"; relaunch "$@"; exit 1; fi
if ! mv "$target" "$previous"; then echo "couldn't move the old app aside"; rm -rf "$incoming"; relaunch "$@"; exit 1; fi
if ! mv "$incoming" "$target"; then echo "couldn't move the new app in; restoring the old one"; mv "$previous" "$target"; rm -rf "$incoming"; relaunch "$@"; exit 1; fi
echo "$(date) swap: done, opening $target"
relaunch "$@"
# The new version writes its version to "started" once its window drew its first screen.
confirmed() { [ "$(cat "$started" 2>/dev/null)" = "$version" ]; }
for _ in $(seq 1 1200); do confirmed && break; sleep 0.1; done
if confirmed; then echo "$(date) swap: the new version started"; rm -rf "$previous" "$started"; exit 0; fi
sleep 1; if confirmed; then echo "$(date) swap: the new version started (late)"; rm -rf "$previous" "$started"; exit 0; fi
if [ ! -d "$previous" ]; then echo "$(date) swap: the new version didn't confirm its start, and there is no old copy to restore; keeping it"; exit 1; fi
echo "$(date) swap: the new version didn't start; restoring the old one"
pkill -f "$target/Contents/MacOS/" 2>/dev/null; sleep 2
rm -rf "$target.failed"
if mv "$target" "$target.failed"; then
  if mv "$previous" "$target"; then rm -rf "$target.failed"; else mv "$target.failed" "$target"; fi
fi
relaunch "$@"
exit 1
