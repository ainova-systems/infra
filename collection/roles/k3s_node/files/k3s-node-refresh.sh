#!/bin/bash
# Managed by the k3s_node role; local edits are overwritten.
# Keeps the Deployments of a list on the newest digest of their tag, from the refresh timer. Runs as root with the
# k3s binary: k3s crictl pulls the tag, k3s kubectl moves the Deployment.
#
# For each line of <list> (namespace, deployment, container or -, tag, copy command; tab-separated): pull the tag and
# read its digest. When it differs from the digest the Deployment runs, and did not fail before, run the copy command
# (the change is skipped when it fails), set the container's image to <repo>@<digest> and wait <timeout> seconds for
# the rollout. A rollout that does not finish brings back the previous digest, which must become ready in turn.
# Every digest taken is appended to <state>/<namespace>.<deployment>/history and printed to the journal; a digest
# that did not become ready goes to rejected there and is not tried again until the tag moves; <state>/checked holds
# the time of the last run in which every Deployment succeeded.
#
# Usage: k3s-node-refresh <list> <state dir> <timeout s>
# Exit 0: every Deployment current, moved, or not deployed yet. Exit 1: at least one failed (see the journal).
set -euo pipefail
# History and state are root-only.
umask 077

list="$1"
state="$2"
timeout="$3"
failed=0

say() { echo "k3s-node-refresh $*"; }
kc() { k3s kubectl "$@"; }

# Repository names without the default registry and its library/ namespace, as containerd may print them.
repo_key() {
  local r="${1#docker.io/}"
  echo "${r#library/}"
}

# The digest (sha256:...) of <repo> among the image references in $2..; empty when none.
digest_of() {
  local repo="$1" ref
  shift
  for ref in "$@"; do
    if [[ "$ref" == *@sha256:* ]] && [ "$(repo_key "${ref%@*}")" = "$(repo_key "$repo")" ]; then
      echo "${ref##*@}"
      return 0
    fi
  done
}

# Waits for the rollout of deployment $2 in namespace $1.
ready() { kc --namespace "$1" rollout status "deployment/$2" --timeout="${timeout}s" >/dev/null 2>&1; }

refresh_one() {
  local ns="$1" deploy="$2" container="$3" tag="$4" copy="$5"
  local key="$ns/$deploy" dir="$state/$ns.$deploy" repo="${4%:*}" lines count spec="" running candidate prev rc
  mkdir -p "$dir"

  record() {
    printf '%s %s %s %s %s %s\n' "$(date +%s)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$key" "$tag" "$1" "$2" >>"$dir/history"
    say "$key: $2: took $1"
  }

  if ! lines="$(kc --namespace "$ns" get deployment "$deploy" --ignore-not-found \
    -o go-template='{{range .spec.template.spec.containers}}{{.name}} {{.image}}{{"\n"}}{{end}}')"; then
    say "$key: reading the Deployment failed"
    return 1
  fi
  if [ -z "$lines" ]; then
    say "$key: not deployed yet; nothing to refresh"
    return 0
  fi
  if [ "$container" = - ]; then
    count="$(printf '%s\n' "$lines" | grep -c .)"
    if [ "$count" -ne 1 ]; then
      say "$key: has $count containers; name the one that follows $tag"
      return 1
    fi
    container="${lines%% *}"
  fi
  while read -r name image; do
    if [ "$name" = "$container" ]; then spec="$image"; fi
  done <<<"$lines"
  if [ -z "$spec" ]; then
    say "$key: has no container $container"
    return 1
  fi

  # The digest it runs: the pinned one, or the one every pod of a Deployment still on the tag reports.
  if [[ "$spec" == *@sha256:* ]]; then
    running="${spec##*@}"
  else
    local selector ids
    # shellcheck disable=SC2016 # a kubectl template, not a shell expansion
    selector="$(kc --namespace "$ns" get deployment "$deploy" \
      -o go-template='{{range $k, $v := .spec.selector.matchLabels}}{{$k}}={{$v}},{{end}}')"
    ids="$(kc --namespace "$ns" get pods --selector "${selector%,}" \
      -o go-template='{{range .items}}{{range .status.containerStatuses}}{{if eq .name "'"$container"'"}}{{.imageID}} {{end}}{{end}}{{end}}')"
    running="$(for id in $ids; do digest_of "$repo" "$id"; done | sort -u)"
    if [ "$(printf '%s\n' "$running" | grep -c .)" -ne 1 ]; then
      # No single digest to come back to: a change now could only go back to the tag, which names the new digest.
      say "$key: its pods do not all report one digest of $repo (a rollout in progress?); trying at the next firing"
      return 1
    fi
  fi

  if ! k3s crictl pull "$tag" >/dev/null; then
    say "$key: pulling $tag failed"
    return 1
  fi
  # shellcheck disable=SC2046 # one word per reference is intended
  candidate="$(digest_of "$repo" $(k3s crictl inspecti --output json "$tag" | grep -oE '"[^"]+@sha256:[a-f0-9]{64}"' | tr -d '"'))"
  if [ -z "$candidate" ]; then
    say "$key: pulled $tag but it carries no digest of $repo"
    return 1
  fi

  if [ "$candidate" = "$running" ]; then
    say "$key: $tag is still $candidate; current"
    return 0
  fi
  # A digest that failed once is not tried again: every firing of the window would break the service.
  if grep -qxF "$repo@$candidate" "$dir/rejected" 2>/dev/null; then
    say "$key: $tag is $candidate, which did not become ready before; staying on $repo@$running until the tag moves"
    return 1
  fi

  if [ -n "$copy" ]; then
    say "$key: running the copy before the change"
    rc=0
    K3S_NODE_NAMESPACE="$ns" K3S_NODE_DEPLOYMENT="$deploy" K3S_NODE_IMAGE="$repo@$candidate" sh -c "$copy" || rc=$?
    if [ "$rc" -ne 0 ]; then
      say "$key: the copy failed (exit $rc); $deploy stays on $repo@$running"
      return 1
    fi
  fi

  prev="$repo@$running"
  say "$key: $tag moved to $candidate; moving $container (was $prev)"
  if ! kc --namespace "$ns" set image "deployment/$deploy" "$container=$repo@$candidate" >/dev/null; then
    say "$key: setting the image failed; nothing changed"
    return 1
  fi
  if ready "$ns" "$deploy"; then
    record "$repo@$candidate" refreshed
    rm -f "$dir/rejected"
    return 0
  fi

  say "$key: $repo@$candidate did not become ready within ${timeout}s; going back to $prev"
  echo "$repo@$candidate" >>"$dir/rejected"
  if kc --namespace "$ns" set image "deployment/$deploy" "$container=$prev" >/dev/null && ready "$ns" "$deploy"; then
    record "$prev" rolled-back
  else
    record "$prev" rollback-not-ready
    say "$key: $prev does not become ready either; see kubectl --namespace $ns describe deployment $deploy"
  fi
  return 1
}

mkdir -p "$state"
exec 9>"$state/lock"
if ! flock --wait 900 9; then
  say "another refresh is still running"
  exit 1
fi

while IFS=$'\t' read -r ns deploy container tag copy; do
  case "$ns" in '' | '#'*) continue ;; esac
  refresh_one "$ns" "$deploy" "$container" "$tag" "${copy:-}" || failed=1
done <"$list"

if [ "$failed" -ne 0 ]; then
  say "at least one Deployment failed; see above"
  exit 1
fi
date +%s >"$state/checked.tmp"
mv -f "$state/checked.tmp" "$state/checked"
