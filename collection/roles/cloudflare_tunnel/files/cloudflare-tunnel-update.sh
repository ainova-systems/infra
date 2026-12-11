#!/bin/bash
# Managed by the cloudflare_tunnel role; local edits are overwritten.
# Moves the tunnel connector of the role to another image or definition without interrupting the tunnel (switch), and
# follows a tag from the refresh timer (refresh). Runs as root against the rootful daemon.
#
# switch <image>: while a connector runs, starts the new one first as <name>-handover from the same definition and
# waits for its /ready to answer 200; only then is the running connector replaced, by the role's container on <image>
# (a container another tool started is removed at this point, after the apply took it over with adopt: true). Once
# that one is ready the handover container goes. A handover that is never ready is removed and the running connector
# is left alone. Cloudflare balances a tunnel over every connector that runs its token, so the tunnel keeps at least
# one ready connector throughout.
#
# refresh <tag> <state dir>: pulls the tag. When its digest differs from the running one, and did not fail before,
# switches to it. Every digest taken is appended to <state dir>/history and printed to the journal; a digest that was
# not ready goes to <state dir>/rejected and is not tried again until the tag moves; <state dir>/checked holds the time
# of the last successful run.
#
# Usage: cloudflare-tunnel-update <container> <definition dir> <metrics port> <timeout s> switch <image>
#        cloudflare-tunnel-update <container> <definition dir> <metrics port> <timeout s> refresh <registry/repo:tag> <state dir>
# Exit 0: switched; refresh also: current, or the container is not running.
# Exit 1: the new image was not ready and the previous connector runs (never stopped, or started again); refresh
#         also: the pull failed, no digest is recorded, or the tag still names a rejected digest.
# Exit 2: the new image was not ready and the previous one is not ready either; a ready handover is kept running.
set -euo pipefail
# History and state are root-only.
umask 077

name="$1"
dir="$2"
port="$3"
timeout="$4"
mode="$5"
handover="$name-handover"

say() { echo "cloudflare-tunnel-update $name: $*"; }

# The repository of an image reference, without tag and digest.
repo_of() {
  local r="${1%@*}"
  case "${r##*/}" in *:*) r="${r%:*}" ;; esac
  echo "$r"
}

# Docker prints repositories of the default registry without it and without library/.
repo_key() {
  local r="${1#docker.io/}"
  echo "${r#library/}"
}

inspect() { docker container inspect --format "$1" "$name" 2>/dev/null || true; }

# Runs the definition as project and container $2 on image $1. Every image is local by now.
up() {
  CLOUDFLARE_TUNNEL_IMAGE="$1" CLOUDFLARE_TUNNEL_CONTAINER="$2" docker compose --project-name "$2" \
    --project-directory "$dir" --file "$dir/compose.yml" up --detach --pull never --force-recreate --remove-orphans
}

remove_handover() {
  CLOUDFLARE_TUNNEL_IMAGE=unused CLOUDFLARE_TUNNEL_CONTAINER="$handover" docker compose --project-name "$handover" \
    --project-directory "$dir" --file "$dir/compose.yml" down --remove-orphans --timeout 30 >/dev/null 2>&1 || true
}

# Starts the definition as container $2 on image $1 and waits for its /ready; says which of the two failed.
start_ready() {
  if ! up "$1" "$2"; then
    say "$2 on $1 did not start"
    return 1
  fi
  if ! ready "$2"; then
    say "$2 on $1 is not ready within ${timeout}s"
    return 1
  fi
}

# /ready of container $1 answers 200 on its own network <container>_default, which the host reaches.
ready() {
  local deadline=$(($(date +%s) + timeout)) ip code
  while true; do
    ip="$(docker container inspect --format "{{with index .NetworkSettings.Networks \"$1_default\"}}{{.IPAddress}}{{end}}" \
      "$1" 2>/dev/null || true)"
    if [ -n "$ip" ]; then
      code="$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 5 "http://$ip:$port/ready" 2>/dev/null || true)"
      if [ "$code" = 200 ]; then return 0; fi
    fi
    [ "$(date +%s)" -lt "$deadline" ] || return 1
    sleep 2
  done
}

# Moves the connector to $1. Returns 0 (moved), 1 (the previous connector runs) or 2 (the previous connector is not
# ready either). Every step is checked explicitly: a caller's || turns off errexit inside the function.
switch() {
  local image="$1" prev prev_id managed running keep="" back
  prev="$(inspect '{{.Config.Image}}')"
  prev_id="$(inspect '{{.Image}}')"
  managed="$(inspect '{{index .Config.Labels "infra.managed-by"}}')"
  running="$(inspect '{{.State.Running}}')"

  # The previous image keeps a local name for the way back: a moved tag or a prune may otherwise drop it.
  if [ -n "$prev_id" ]; then
    keep="$(repo_of "$image"):previous-$name"
    if ! docker image tag "$prev_id" "$keep"; then
      say "could not keep the previous image as $keep; nothing changed"
      return 1
    fi
  fi

  remove_handover
  if [ "$running" = true ]; then
    say "starting $image as $handover next to the running $name (on $prev)"
    if ! start_ready "$image" "$handover"; then
      say "$name keeps running on $prev"
      remove_handover
      docker image rm "$keep" >/dev/null 2>&1 || true
      return 1
    fi
    say "$handover is ready; replacing $name"
  fi
  if [ -n "$prev" ] && [ "$managed" != cloudflare_tunnel ]; then
    say "removing the container $name another tool started"
    if ! docker container rm --force "$name" >/dev/null; then
      remove_handover
      return 1
    fi
  fi

  if start_ready "$image" "$name"; then
    say "$name on $image is ready"
    remove_handover
    if [ -n "$keep" ]; then docker image rm "$keep" >/dev/null 2>&1 || true; fi
    if [[ "$prev" == *@sha256:* ]] && [ "$prev" != "$image" ]; then docker image rm "$prev" >/dev/null 2>&1 || true; fi
    return 0
  fi

  if [ -z "$prev" ]; then
    return 1
  fi
  # A digest reference resolves while its image is kept; any other reference goes back by the kept local name.
  back="$prev"
  if [[ "$prev" != *@sha256:* ]]; then back="$keep"; fi
  say "going back to $back"
  if start_ready "$back" "$name"; then
    say "$name on $back is ready again"
    remove_handover
    docker image rm "$keep" >/dev/null 2>&1 || true
    return 1
  fi
  say "$back is not ready either; see docker logs $name (a ready $handover keeps serving the tunnel)"
  return 2
}

refresh() {
  local tag="$1" state="$2" repo history rejected recorded running running_id candidate rc
  repo="${tag%:*}"
  history="$state/history"
  rejected="$state/rejected"

  record() {
    printf '%s %s %s %s %s\n' "$(date +%s)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$tag" "$1" "$2" >>"$history"
    say "$2: took $1"
  }
  checked() {
    date +%s >"$state/checked.tmp"
    mv -f "$state/checked.tmp" "$state/checked"
  }

  recorded="$(awk -v tag="$tag" 'NF == 5 && $3 == tag { image = $4 } END { print image }' "$history" 2>/dev/null || true)"
  if [ -z "$recorded" ]; then
    say "no digest of $tag recorded in $history; apply the role first"
    exit 1
  fi
  if [ "$(inspect '{{.State.Running}}')" != true ]; then
    say "container is not running; nothing to refresh"
    exit 0
  fi
  running="$(inspect '{{.Config.Image}}')"
  running_id="$(inspect '{{.Id}}')"

  if ! docker pull --quiet "$tag" >/dev/null; then
    say "pulling $tag failed"
    exit 1
  fi
  candidate=""
  for ref in $(docker image inspect --format '{{range .RepoDigests}}{{.}} {{end}}' "$tag"); do
    if [ -z "$candidate" ] && [ "$(repo_key "${ref%@*}")" = "$(repo_key "$repo")" ]; then
      candidate="$repo@${ref##*@}"
    fi
  done
  if [ -z "$candidate" ]; then
    say "pulled $tag but it carries no digest of $repo"
    exit 1
  fi

  if [ "$candidate" = "$running" ]; then
    say "$tag is still ${candidate##*@}; current"
    checked
    exit 0
  fi
  # A digest that was not ready once is not tried again at every firing of the window.
  if grep -qxF "$candidate" "$rejected" 2>/dev/null; then
    say "$tag is ${candidate##*@}, which was not ready before; staying on $running until the tag moves"
    exit 1
  fi

  say "$tag moved to ${candidate##*@}; switching (was $running)"
  rc=0
  switch "$candidate" || rc=$?
  case "$rc" in
    0)
      record "$candidate" refreshed
      checked
      # The tag moved on, so the images of digests rejected before are released.
      if [ -f "$rejected" ]; then
        while IFS= read -r gone; do
          if [ -n "$gone" ]; then docker image rm "$gone" >/dev/null 2>&1 || true; fi
        done <"$rejected"
        rm -f "$rejected"
      fi
      exit 0
      ;;
    1)
      echo "$candidate" >>"$rejected"
      # Recorded only when the running connector was replaced and came back; a handover that was never ready left it alone.
      if [ "$(inspect '{{.Config.Image}}')" = "$running" ] && [ "$(inspect '{{.Id}}')" != "$running_id" ]; then
        record "$running" rolled-back
      fi
      ;;
    *)
      echo "$candidate" >>"$rejected"
      record "$running" rollback-not-ready
      ;;
  esac
  # The rejected image stays until the tag moves, so a later firing's pull downloads nothing.
  exit 1
}

exec 9>"$dir/update.lock"
if ! flock --wait 900 9; then
  say "another update of this connector is still running"
  exit 1
fi

case "$mode" in
  switch)
    rc=0
    switch "$6" || rc=$?
    exit "$rc"
    ;;
  refresh)
    refresh "$6" "$7"
    ;;
  *)
    say "unknown mode $mode (switch, refresh)"
    exit 2
    ;;
esac
