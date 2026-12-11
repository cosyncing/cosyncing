#!/bin/sh
# cosyncing standalone client update helper, format 1 (Linux and macOS).
#
# Started detached by the running app after it staged and verified a signed
# release next to its own install root. It proves the app exited, swaps the two
# trees with renames in one directory, reopens the app, and accepts the update
# only when the new build reports its own start. Anything else restores the
# previous tree or, when that is not provably safe, keeps both for recovery.
#
# Positional arguments, never evaluated as code:
#   1 job directory      (helper.state and startup.ack live here)
#   2 app pid            (the process that asked; alive when this starts)
#   3 install root       (canonical; renamed, never deleted)
#   4 candidate tree     (same parent as the root)
#   5 retired name       (same parent as the root)
#   6 executable         (relative to the root)
#   7 relaunch mode      (exec | macos)
#   8 safe downgrade     (1 when the signed release allows the old build back)
#   9 target version     (what the new build must report)
#  10 exit deadline (s)  11 startup deadline (s)
set -u
job=$1 app_pid=$2 root=$3 candidate=$4 retired=$5 executable=$6 mode=$7 safe=$8 version=$9
shift 9
exit_wait=$1 start_wait=$2
state="$job/helper.state"
ack="$job/startup.ack"
failed_tree="$(dirname "$root")/.cosyncing-client.failed-$(basename "$job")"

say() {
  printf 'phase=%s\ndetail=%s\nhelperPid=%s\n' "$1" "$2" "$$" > "$state.tmp" && mv -f "$state.tmp" "$state"
}

# Start identity, so a reused pid is never mistaken for the app that asked.
start_of() {
  if [ -r "/proc/$1/stat" ]; then
    sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | cut -d' ' -f20
  else
    ps -p "$1" -o lstart= 2>/dev/null
  fi
}

exe_of() {
  if [ -e "/proc/$1/exe" ]; then readlink "/proc/$1/exe" 2>/dev/null; else ps -p "$1" -o comm= 2>/dev/null; fi
}

# Pids of this user's processes whose executable is inside the root.
pids_in_root() {
  if [ -e /proc/self/exe ]; then
    for entry in /proc/[0-9]*; do
      target=$(readlink "$entry/exe" 2>/dev/null) || continue
      case "$target" in "$root"/*) printf '%s\n' "${entry#/proc/}" ;; esac
    done
  else
    ps -axo pid=,comm= 2>/dev/null | awk -v r="$root/" '{ p = $1; sub(/^[ ]*[0-9]+[ ]+/, ""); if (index($0, r) == 1) print p }'
  fi
}

now() { date +%s; }
pause() { sleep 0.2 2>/dev/null || sleep 1; }

launch() {
  if [ "$mode" = macos ]; then
    /usr/bin/open -n -a "$root" --args "--cosyncing-update=$job" >/dev/null 2>&1
    return
  fi
  COSYNCING_STANDALONE_UPDATE_JOB=$job
  export COSYNCING_STANDALONE_UPDATE_JOB
  if command -v setsid >/dev/null 2>&1; then
    (cd "$root" && exec setsid "./$executable" >/dev/null 2>&1 < /dev/null) &
  else
    (cd "$root" && exec "./$executable" >/dev/null 2>&1 < /dev/null) &
  fi
}

# Ask the candidate to stop once and wait a bounded time. Prints nothing; the
# exit status says whether the root is free of running processes.
stop_root() {
  for pid in $(pids_in_root); do kill -TERM "$pid" 2>/dev/null; done
  deadline=$(( $(now) + 10 ))
  while [ -n "$(pids_in_root)" ]; do
    [ "$(now)" -lt "$deadline" ] || return 1
    pause
  done
  return 0
}

app_start=$(start_of "$app_pid")
if [ -z "$app_start" ]; then say failed app-not-running; exit 1; fi
say waiting-for-exit runner-ready

deadline=$(( $(now) + exit_wait ))
while [ "$(start_of "$app_pid")" = "$app_start" ]; do
  if [ "$(now)" -ge "$deadline" ]; then say failed app-did-not-exit; exit 1; fi
  pause
done

# Another window of the same copy keeps its files open; it is not ours to end.
if [ -n "$(pids_in_root)" ]; then say failed client-still-running; exit 1; fi

say replacing swap-started
if ! mv "$root" "$retired" 2>/dev/null; then
  say failed swap-refused
  launch
  exit 1
fi
if ! mv "$candidate" "$root" 2>/dev/null; then
  if mv "$retired" "$root" 2>/dev/null; then
    say rolled_back swap-incomplete
    launch
  else
    say needs_attention swap-restore-failed
  fi
  exit 1
fi

rm -f "$ack"
say verifying opening-app
launch
deadline=$(( $(now) + start_wait ))
while :; do
  if [ -f "$ack" ]; then
    ack_pid='' ack_version=''
    read -r ack_pid ack_version < "$ack" || true
    if [ -n "$ack_pid" ] && [ "$ack_version" = "$version" ] && [ "$(exe_of "$ack_pid")" = "$root/$executable" ]; then
      rm -rf "$retired"
      say succeeded app-updated-and-running
      exit 0
    fi
  fi
  [ "$(now)" -lt "$deadline" ] || break
  pause
done

# No startup proof. The old build may come back only when the signed release
# says it can run against whatever the new one may have written, and only after
# the candidate has stopped.
if [ "$safe" != 1 ]; then say needs_attention startup-unconfirmed; exit 1; fi
if ! stop_root; then say needs_attention candidate-still-running; exit 1; fi
if mv "$root" "$failed_tree" 2>/dev/null; then
  if mv "$retired" "$root" 2>/dev/null; then
    rm -rf "$failed_tree"
    say rolled_back startup-unconfirmed
    launch
    exit 1
  fi
  # Never leave the install path empty: put the candidate back where it was.
  mv "$failed_tree" "$root" 2>/dev/null
fi
say needs_attention rollback-incomplete
exit 1
