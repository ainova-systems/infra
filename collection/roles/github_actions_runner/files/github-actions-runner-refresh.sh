#!/bin/bash
# Managed by the github_actions_runner role; local edits are overwritten.
# Image refresh of one runner instance that follows a tag. Its timer runs it inside the refresh window, as root
# for the rootful daemon or as the runner account for its rootless daemon (DOCKER_HOST from the unit).
#
# Pulls the tag. When the tag's digest differs from the running one and no job runs in the container, recreates
# the container on the new digest (the data volume and its registration stay) and waits for the listener. A
# runner that does not log "Listening for Jobs" in time goes back to the previous digest, and that digest is
# listed in <state dir>/rejected so it is not tried again. The replaced image is removed only once the new one
# listens. Every digest taken is appended to <state dir>/history and printed to the journal; <state dir>/checked
# holds the time of the last successful run.
#
# Usage: github-actions-runner-refresh <container> <definition dir> <registry/repo:tag> <state dir> <listen timeout s>
# Exit 0: current, refreshed, busy (tried again at the next firing of the window) or not running.
# Exit 1: pull failed, no digest recorded, the tag still names a rejected digest, or the new digest did not listen.
set -euo pipefail

name="$1"
dir="$2"
tag="$3"
state="$4"
listen_timeout="$5"
repo="${tag%:*}"
history="$state/history"
rejected="$state/rejected"
keep="$repo:refresh-previous-$name"

say() { echo "github-actions-runner-refresh $name: $*"; }

# Docker prints repositories of the default registry without it and without library/.
repo_key() {
  local r="${1#docker.io/}"
  echo "${r#library/}"
}

record() {
  printf '%s %s %s %s %s\n' "$(date +%s)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$tag" "$1" "$2" >>"$history"
  say "$2: took $1"
}

checked() {
  date +%s >"$state/checked.tmp"
  mv -f "$state/checked.tmp" "$state/checked"
}

# Both images are local (the one just pulled, the one the container ran), so neither direction needs the registry.
up() {
  GITHUB_ACTIONS_RUNNER_IMAGE="$1" docker compose --project-directory "$dir" --file "$dir/compose.yml" \
    up --detach --pull never --remove-orphans
}

# Reads the whole output (no grep -q) so the producer never dies of a closed pipe under pipefail.
listening() {
  local deadline=$(($(date +%s) + listen_timeout))
  while true; do
    if docker logs "$name" 2>&1 | grep 'Listening for Jobs' >/dev/null; then
      return 0
    fi
    [ "$(date +%s)" -lt "$deadline" ] || return 1
    sleep 5
  done
}

exec 9>"$state/lock"
if ! flock --nonblock 9; then
  say "another refresh of this runner is running"
  exit 0
fi

recorded="$(awk -v tag="$tag" 'NF == 5 && $3 == tag { image = $4 } END { print image }' "$history" 2>/dev/null || true)"
if [ -z "$recorded" ]; then
  say "no digest of $tag recorded in $history; apply the role first"
  exit 1
fi

if [ "$(docker container inspect --format '{{.State.Running}}' "$name" 2>/dev/null || true)" != "true" ]; then
  say "container is not running; nothing to refresh"
  exit 0
fi
running="$(docker container inspect --format '{{.Config.Image}}' "$name")"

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

# A digest that did not listen once is not tried again: every firing of the window would interrupt the runner.
if grep -qxF "$candidate" "$rejected" 2>/dev/null; then
  say "$tag is ${candidate##*@}, which did not listen before; staying on $running until the tag moves"
  exit 1
fi

# A runner whose processes cannot be listed counts as busy: it is never recreated blind.
if ! processes="$(docker top "$name" -eo pid,args)" || grep 'Runner.Worker' <<<"$processes" >/dev/null; then
  say "$tag moved to ${candidate##*@}, but a job is running; trying again at the next firing of the window"
  exit 0
fi

# The moved tag left the running image without a name; once its container is gone the image store may drop it.
# A local name keeps it for the way back until the new digest listens.
docker image tag "$(docker container inspect --format '{{.Image}}' "$name")" "$keep"

say "$tag moved to ${candidate##*@}; recreating the idle runner (was $running)"
if up "$candidate" && listening; then
  record "$candidate" refreshed
  checked
  # Only now is the replaced image removed: the name first, then the image if nothing else uses it.
  docker image rm "$keep" >/dev/null 2>&1 || true
  docker image rm "$running" >/dev/null 2>&1 || true
  say "released the replaced image $running"
  # The tag moved on, so the images of digests rejected before are released too.
  if [ -f "$rejected" ]; then
    while IFS= read -r gone; do
      [ -n "$gone" ] && docker image rm "$gone" >/dev/null 2>&1 || true
    done <"$rejected"
    rm -f "$rejected"
  fi
  exit 0
fi

echo "$candidate" >>"$rejected"
say "$candidate did not log Listening for Jobs within ${listen_timeout}s; going back to $running"
if up "$running" && listening; then
  record "$running" rolled-back
  docker image rm "$keep" >/dev/null 2>&1 || true
else
  # The local name stays, so a later apply still finds the previous image.
  record "$running" rollback-not-listening
  say "$running is not listening either; see docker logs $name"
fi
# The rejected image stays until the tag moves: every firing pulls the tag first, and a kept image makes that pull
# cost no download.
exit 1
