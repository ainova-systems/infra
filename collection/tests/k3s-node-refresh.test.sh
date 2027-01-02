#!/usr/bin/env bash
# Tests of the k3s_node refresh script (roles/k3s_node/files/k3s-node-refresh.sh) against a stub k3s: the stub keeps
# one Deployment's image in a file, answers rollout status from a list of images that never become ready, and
# serves the digest a tag names. Run by scripts/validate.sh; needs bash only.
# The conditions are evaluated later by check(), so they stay in single quotes and read rc there.
# shellcheck disable=SC2016,SC2034
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$ROOT/roles/k3s_node/files/k3s-node-refresh.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

A="sha256:$(printf 'a%.0s' {1..64})"
B="sha256:$(printf 'b%.0s' {1..64})"
REPO=registry.example/app/web
TAG="$REPO:stable"

mkdir -p "$WORK/bin"
cat >"$WORK/bin/k3s" <<'STUB'
#!/usr/bin/env bash
# Stub of k3s kubectl and k3s crictl for one Deployment "web" with one container "web".
s="$STUB_DIR"
echo "$*" >>"$s/calls"
tool="$1"; shift
if [ "$tool" = crictl ]; then
  case "$1" in
    pull) [ ! -f "$s/pull-fails" ] ;;
    inspecti) printf '{"status":{"repoDigests":["%s"]}}\n' "$(cat "$s/tag-digest")" ;;
  esac
  exit
fi
args="$*"
case "$args" in
  *"get deployment"*containers*) [ -f "$s/spec" ] && echo "web $(cat "$s/spec")"; exit 0 ;;
  *"get deployment"*selector*) echo "app=web,"; exit 0 ;;
  *"get pods"*) cat "$s/pods" 2>/dev/null; exit 0 ;;
  *"set image"*) echo "${args##*web=}" >"$s/spec"; exit 0 ;;
  *"rollout status"*) ! grep -qxF "$(cat "$s/spec")" "$s/never-ready" 2>/dev/null ;;
esac
STUB
chmod +x "$WORK/bin/k3s"

fails=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1" >&2; fails=$((fails + 1)); fi; }

# Sets up a fresh stub and state; the Deployment's image is $1, the tag names $2.
fresh() {
  export STUB_DIR="$WORK/stub.$RANDOM"
  STATE="$WORK/state.$RANDOM"
  mkdir -p "$STUB_DIR"
  echo "$1" >"$STUB_DIR/spec"
  echo "$REPO@$2" >"$STUB_DIR/tag-digest"
  printf 'apps\tweb\t-\t%s\t%s\n' "$TAG" "${3:-}" >"$STUB_DIR/list"
}
run() {
  rc=0
  PATH="$WORK/bin:$PATH" bash "$SCRIPT" "$STUB_DIR/list" "$STATE" 5 >"$STUB_DIR/out" 2>&1 || rc=$?
}
history() { cat "$STATE/apps.web/history" 2>/dev/null || true; }

fresh "$REPO@$A" "$A"
run
check "a Deployment on the tag's digest stays" '[ $rc -eq 0 ] && ! grep -q "set image" "$STUB_DIR/calls" && [ -f "$STATE/checked" ]'

fresh "$REPO@$A" "$B" "touch \"\$K3S_NODE_COPY_MARK\""
export K3S_NODE_COPY_MARK="$WORK/copied.$RANDOM"
run
check "a moved tag runs the copy, then moves the Deployment to the new digest" \
  '[ $rc -eq 0 ] && [ -f "$K3S_NODE_COPY_MARK" ] && [ "$(cat "$STUB_DIR/spec")" = "$REPO@$B" ] && history | grep -q " refreshed$"'

fresh "$REPO@$A" "$B" "exit 3"
run
check "a failed copy leaves the Deployment on its digest and fails the run" \
  '[ $rc -eq 1 ] && [ "$(cat "$STUB_DIR/spec")" = "$REPO@$A" ] && ! grep -q "set image" "$STUB_DIR/calls" && [ ! -f "$STATE/checked" ]'

fresh "$REPO@$A" "$B"
echo "$REPO@$B" >"$STUB_DIR/never-ready"
run
check "a digest that never becomes ready brings back the previous one and is rejected" \
  '[ $rc -eq 1 ] && [ "$(cat "$STUB_DIR/spec")" = "$REPO@$A" ] && grep -qxF "$REPO@$B" "$STATE/apps.web/rejected" && history | grep -q " rolled-back$"'
: >"$STUB_DIR/calls"
run
check "a rejected digest is not tried again while the tag names it" '[ $rc -eq 1 ] && ! grep -q "set image" "$STUB_DIR/calls"'

fresh "$REPO@$A" "$B"
printf '%s\n%s\n' "$REPO@$B" "$REPO@$A" >"$STUB_DIR/never-ready"
run
check "a previous digest that does not become ready either is recorded as such" \
  '[ $rc -eq 1 ] && history | grep -q " rollback-not-ready$"'

fresh "$TAG" "$A"
echo "$REPO@$A " >"$STUB_DIR/pods"
run
check "a Deployment still on the tag whose pods run its digest stays" '[ $rc -eq 0 ] && ! grep -q "set image" "$STUB_DIR/calls"'

fresh "$TAG" "$B"
printf '%s %s ' "$REPO@$A" "$REPO@$B" >"$STUB_DIR/pods"
run
check "pods on two digests postpone the change" '[ $rc -eq 1 ] && ! grep -q "set image" "$STUB_DIR/calls"'

fresh "$REPO@$A" "$B"
rm "$STUB_DIR/spec"
run
check "a Deployment not deployed yet is skipped" '[ $rc -eq 0 ] && ! grep -q "crictl pull" "$STUB_DIR/calls"'

fresh "$REPO@$A" "$B"
touch "$STUB_DIR/pull-fails"
run
check "a failed pull changes nothing and fails the run" '[ $rc -eq 1 ] && ! grep -q "set image" "$STUB_DIR/calls"'

if [ "$fails" -gt 0 ]; then
  echo "$fails k3s-node-refresh test(s) failed" >&2
  exit 1
fi
echo "OK: k3s-node-refresh"
