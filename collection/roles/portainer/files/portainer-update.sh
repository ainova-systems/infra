#!/bin/bash
# Managed by the portainer role; local edits are overwritten.
# Moves the Portainer container of the role to another image with its data kept safe (switch), and follows a tag
# from the refresh timer (refresh). Runs as root against the rootful daemon.
#
# switch <image>: stops the container, copies its data volume to <backup dir>/<UTC time>.tar (the newest <kept> copies
# stay), starts the role's container on <image> from the definition and waits for the status API. A container another
# tool started (the apply took it over with adopt: true) is removed only after the copy. When the new image does not
# answer within the timeout, the container stops, the copy comes back (Portainer's database upgrade is one-way) and
# the previous image starts again on it.
#
# refresh <tag> <state dir>: pulls the tag. When its digest differs from the running one, and did not fail before,
# switches to it. Every digest taken is appended to <state dir>/history and printed to the journal; a digest that did
# not answer goes to <state dir>/rejected and is not tried again until the tag moves; <state dir>/checked holds the
# time of the last successful run.
#
# Usage: portainer-update <container> <definition dir> <volume> <backup dir> <kept> <timeout s> <status url> switch <image>
#        portainer-update <container> <definition dir> <volume> <backup dir> <kept> <timeout s> <status url> refresh <registry/repo:tag> <state dir>
# Exit 0: switched; refresh also: current, or the container is not running.
# Exit 1: the new image did not answer and the previous one runs again on the data from before; refresh also: the pull
#         failed, no digest is recorded, or the tag still names a rejected digest.
# Exit 2: the new image did not answer and the previous one does not answer either.
# Exit 3: switch stopped before the change (the previous image could not be kept, the container not stopped or its
#         data not copied); the previous container runs as before.
set -euo pipefail
# Copies, history and state are root-only.
umask 077

name="$1"
dir="$2"
volume="$3"
backups="$4"
kept="$5"
timeout="$6"
status_url="$7"
mode="$8"

say() { echo "portainer-update $name: $*"; }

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

# Every image is local by now (pulled, or the one the container ran), so no direction needs the registry.
up() {
  PORTAINER_IMAGE="$1" docker compose --project-directory "$dir" --file "$dir/compose.yml" \
    up --detach --pull never --force-recreate --remove-orphans
}

# Reads the whole output (no grep -q) so the producer never dies of a closed pipe under pipefail.
answers() {
  local deadline=$(($(date +%s) + timeout))
  while true; do
    if curl --silent --insecure --fail --max-time 5 "$status_url" 2>/dev/null | grep '"Version"' >/dev/null; then
      return 0
    fi
    [ "$(date +%s)" -lt "$deadline" ] || return 1
    sleep 3
  done
}

# Starts the role's container on image $1 and waits for the status API; says which of the two failed.
start_answers() {
  if ! up "$1"; then
    say "$name on $1 did not start"
    return 1
  fi
  if ! answers; then
    say "$name on $1 does not answer on $status_url within ${timeout}s"
    return 1
  fi
}

mountpoint() { docker volume inspect --format '{{.Mountpoint}}' "$volume"; }

# A copy of the stopped container's data; the newest <kept> copies stay. Prints the copy's path.
backup() {
  local data file
  data="$(mountpoint)" || return 1
  file="$backups/$(date -u +%Y%m%dT%H%M%S.%NZ).tar"
  tar --create --numeric-owner --file "$file.part" --directory "$data" . || return 1
  mv -f "$file.part" "$file" || return 1
  find "$backups" -maxdepth 1 -type f -name '*.tar' | sort | head -n -"$kept" | xargs -r rm -f --
  echo "$file"
}

restore() {
  local data
  data="$(mountpoint)" || return 1
  find "$data" -mindepth 1 -delete || return 1
  tar --extract --numeric-owner --same-permissions --file "$1" --directory "$data"
}

# Moves the container to $1. Returns 0 (moved), 1 (back on the previous image and its data), 2 (the previous image
# does not answer either) or 3 (stopped before the change: the previous container runs as it did). Every step is
# checked explicitly: a caller's || turns off errexit inside the function.
switch() {
  local image="$1" prev prev_id managed running copy="" keep="" back
  prev="$(inspect '{{.Config.Image}}')"
  prev_id="$(inspect '{{.Image}}')"
  managed="$(inspect '{{index .Config.Labels "infra.managed-by"}}')"
  running="$(inspect '{{.State.Running}}')"

  # The previous image keeps a local name for the way back: a moved tag or a prune may otherwise drop it.
  if [ -n "$prev_id" ]; then
    keep="$(repo_of "$image"):previous-$name"
    if ! docker image tag "$prev_id" "$keep"; then
      say "could not keep the previous image as $keep; nothing changed"
      return 3
    fi
  fi
  if [ "$running" = true ]; then
    say "stopping $name (on $prev)"
    if ! docker container stop --time 30 "$name" >/dev/null; then
      say "could not stop $name; nothing changed"
      return 3
    fi
  fi
  if [ -n "$(find "$(mountpoint)" -mindepth 1 -maxdepth 1 -print -quit)" ]; then
    if ! copy="$(backup)"; then
      say "copying the data of $volume failed; starting $name again on $prev"
      if [ "$running" = true ]; then docker container start "$name" >/dev/null || true; fi
      return 3
    fi
    say "copied the data of $volume to $copy"
  fi
  if [ -n "$prev" ] && [ "$managed" != portainer ]; then
    say "removing the container $name another tool started; volume $volume stays"
    if ! docker container rm "$name" >/dev/null; then
      if [ "$running" = true ]; then docker container start "$name" >/dev/null || true; fi
      return 3
    fi
  fi

  say "starting $image"
  if start_answers "$image"; then
    say "$image answers on $status_url"
    if [ -n "$keep" ]; then docker image rm "$keep" >/dev/null 2>&1 || true; fi
    if [[ "$prev" == *@sha256:* ]] && [ "$prev" != "$image" ]; then docker image rm "$prev" >/dev/null 2>&1 || true; fi
    return 0
  fi

  docker container stop --time 30 "$name" >/dev/null 2>&1 || true
  if [ -n "$copy" ]; then
    if ! restore "$copy"; then
      say "restoring the data of $volume from $copy failed; $name stays stopped"
      return 2
    fi
    say "restored the data of $volume from $copy"
  fi
  if [ -z "$prev" ]; then
    return 1
  fi
  # A digest reference resolves while its image is kept; any other reference goes back by the kept local name.
  back="$prev"
  if [[ "$prev" != *@sha256:* ]]; then back="$keep"; fi
  say "going back to $back"
  if start_answers "$back"; then
    say "$back answers again on $status_url"
    docker image rm "$keep" >/dev/null 2>&1 || true
    return 1
  fi
  say "$back does not answer either; see docker logs $name"
  return 2
}

refresh() {
  local tag="$1" state="$2" repo history rejected recorded running candidate rc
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
  # A digest that did not answer once is not tried again: every firing of the window would stop Portainer.
  if grep -qxF "$candidate" "$rejected" 2>/dev/null; then
    say "$tag is ${candidate##*@}, which did not answer before; staying on $running until the tag moves"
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
      record "$running" rolled-back
      ;;
    3)
      say "nothing changed; trying again at the next firing of the window"
      ;;
    *)
      echo "$candidate" >>"$rejected"
      record "$running" rollback-not-answering
      ;;
  esac
  # The rejected image stays until the tag moves, so a later firing's pull downloads nothing.
  exit 1
}

mkdir -p "$backups"
exec 9>"$backups/lock"
if ! flock --wait 900 9; then
  say "another update of this container is still running"
  exit 1
fi

case "$mode" in
  switch)
    rc=0
    switch "$9" || rc=$?
    exit "$rc"
    ;;
  refresh)
    refresh "$9" "${10}"
    ;;
  *)
    say "unknown mode $mode (switch, refresh)"
    exit 2
    ;;
esac
