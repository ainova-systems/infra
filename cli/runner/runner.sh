#!/usr/bin/env bash
# The Linux half of the infra CLI. The CLI starts it directly on Linux and through wsl.exe on Windows,
# passing every value in the environment (WSLENV on Windows), never a secret on a command line:
#
#   INFRA_MODE           playbook | syntax | trust
#   INFRA_CACHE          cache root (default ${XDG_CACHE_HOME:-$HOME/.cache}/infra)
#   INFRA_SOURCE_URL     the infra repository, and INFRA_SOURCE_COMMIT the locked commit, or
#   INFRA_SOURCE_DIR     a local checkout instead (development; the CLI warns)
#   INFRA_BUNDLE         directory with the generated ansible.cfg, inventory.yml and playbooks
#   INFRA_ANSIBLE_DIR    the project's Ansible directory (group_vars/, host_vars/, roles/, playbooks)
#   INFRA_PLAYBOOK       a playbook in the bundle, or a path under INFRA_ANSIBLE_DIR (playbook mode)
#   INFRA_SSH_IDENTITY_FILE  admin key loaded from stdin into a per-run ssh-agent when none runs
#   INFRA_TRUST_ADDRESS, INFRA_TRUST_PORT, INFRA_TRUST_FINGERPRINT  (trust mode; an empty fingerprint accepts
#                        the key the host presents)
#   INFRA_KNOWN_HOSTS    the known_hosts file trust mode writes (default ~/.ssh/known_hosts)
#
# Arguments are passed to ansible-playbook unchanged. The toolchain is pinned by the locked source:
# a virtualenv per collection/requirements.txt, dependency collections per collection/requirements.yml,
# and ainova.infra linked from the source's collection/ directory. Nothing is written to the project.
set -euo pipefail

die() { printf 'infra runner: %s\n' "$*" >&2; exit 2; }
note() { printf 'infra runner: %s\n' "$*" >&2; }

mode=${INFRA_MODE:-}
cache=${INFRA_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/infra}
mkdir -p "$cache"
chmod 700 "$cache"

hash12() { sha256sum "$1" | cut -c1-12; }

# A host key: the one the host presents is recorded (with INFRA_TRUST_FINGERPRINT, only when it matches), an
# unchanged key writes nothing, and a changed one replaces every line of the host with a warning naming both. Only a
# recorded key of the presented type is the host's key: lines of other types alone make it a first contact.
if [ "$mode" = trust ]; then
  addr=${INFRA_TRUST_ADDRESS:-}; port=${INFRA_TRUST_PORT:-22}; want=${INFRA_TRUST_FINGERPRINT:-}
  [ -n "$addr" ] || die 'no address to trust'
  [ -z "$want" ] || [[ $want =~ ^SHA256:[A-Za-z0-9+/]{43}$ ]] || die 'fingerprint must be SHA256:<43 characters>'
  line=$(ssh-keyscan -p "$port" -t ed25519 "$addr" 2>/dev/null | grep -v '^#' | head -n 1 || true)
  [ -n "$line" ] || die "no ed25519 host key from $addr:$port"
  got=$(printf '%s\n' "$line" | ssh-keygen -lf - | awk '{print $2}')
  [ -z "$want" ] || [ "$got" = "$want" ] || die "host key of $addr:$port is $got, not $want; nothing was recorded"
  known=${INFRA_KNOWN_HOSTS:-$HOME/.ssh/known_hosts}
  lookup=$addr; [ "$port" = 22 ] || lookup="[$addr]:$port"
  key=$(printf '%s\n' "$line" | awk '{print $2, $3}')
  record() {
    if [ -s "$known" ] && [ -n "$(tail -c 1 "$known")" ]; then printf '\n' >> "$known"; fi
    printf '%s\n' "$line" >> "$known"
  }
  # ssh-keygen -F also finds hashed entries (HashKnownHosts); markers are not a host's own key, and a key of another
  # type (an ecdsa line from an earlier ssh) is left as it is rather than read as a changed key.
  recorded=$(ssh-keygen -F "$lookup" -f "$known" 2>/dev/null | grep -v '^[#@]' | awk -v type="${key%% *}" '$2 == type' || true)
  if [ -z "$recorded" ]; then
    dir=$(dirname "$known")
    [ -d "$dir" ] || { mkdir -p "$dir"; chmod 700 "$dir"; }
    record
    note "recorded $lookup $got in $known"
  elif printf '%s\n' "$recorded" | awk -v key="$key" '($2 " " $3) == key { found = 1 } END { exit !found }'; then
    note "$lookup is unchanged ($got) in $known"
  else
    was=$(printf '%s\n' "$recorded" | ssh-keygen -lf - | awk '{print $2}' | sort -u | paste -sd ' ' -)
    # Removes every line of the host, hashed or not, and keeps the previous file as $known.old.
    ssh-keygen -R "$lookup" -f "$known" >/dev/null 2>&1 || die "cannot remove the previous key of $lookup from $known"
    record
    note "warning: the host key of $lookup changed from $was to $got; replaced it in $known (the previous file is $known.old). If the host was not rebuilt, find out why before you connect."
  fi
  # The CLI records the same line for the workstation's own ssh (Windows).
  printf 'INFRA_KNOWN_HOST %s\n' "$line"
  exit 0
fi

case $mode in playbook|syntax) ;; *) die "unknown INFRA_MODE '$mode'";; esac
[ -d "${INFRA_BUNDLE:-}" ] || die 'INFRA_BUNDLE is not a directory'
[ -d "${INFRA_ANSIBLE_DIR:-}" ] || die 'INFRA_ANSIBLE_DIR is not a directory'

# The locked source: a local checkout in development, else the exact commit, fetched once.
if [ -n "${INFRA_SOURCE_DIR:-}" ]; then
  source_dir=$INFRA_SOURCE_DIR
  [ -f "$source_dir/collection/galaxy.yml" ] || die "INFRA_SOURCE_DIR $source_dir holds no collection/galaxy.yml"
  source_key=dev-$(printf '%s' "$source_dir" | sha256sum | cut -c1-12)
else
  url=${INFRA_SOURCE_URL:-}; commit=${INFRA_SOURCE_COMMIT:-}
  [[ $url =~ ^https://[^[:space:]]+$ ]] || die 'INFRA_SOURCE_URL must be an https URL'
  [[ $commit =~ ^[0-9a-f]{40}$ ]] || die 'INFRA_SOURCE_COMMIT must be a 40-character commit'
  source_dir=$cache/source/$commit
  if [ ! -f "$source_dir/.complete" ]; then
    command -v git >/dev/null 2>&1 || die 'git is required to fetch the locked source'
    rm -rf "$source_dir.partial"
    mkdir -p "$source_dir.partial"
    git -C "$source_dir.partial" init -q
    git -C "$source_dir.partial" fetch -q --depth 1 "$url" "$commit"
    git -C "$source_dir.partial" -c advice.detachedHead=false checkout -q FETCH_HEAD
    got=$(git -C "$source_dir.partial" rev-parse HEAD)
    [ "$got" = "$commit" ] || die "fetched $got, not the locked $commit"
    touch "$source_dir.partial/.complete"
    rm -rf "$source_dir"
    mv "$source_dir.partial" "$source_dir"
  fi
  source_key=$commit
fi
collection=$source_dir/collection

# Pinned Python toolchain, one virtualenv per requirements content.
requirements=$collection/requirements.txt
[ -f "$requirements" ] || die "the source has no collection/requirements.txt"
venv=$cache/venv-$(hash12 "$requirements")
if [ ! -f "$venv/.complete" ]; then
  command -v python3 >/dev/null 2>&1 || die 'python3 is required for the Ansible toolchain'
  rm -rf "$venv"
  python3 -m venv "$venv" 2>/dev/null || die 'python3 cannot create a virtualenv; install the python3-venv package'
  note "installing the pinned toolchain into $venv"
  "$venv/bin/python" -m pip install --quiet --disable-pip-version-check -r "$requirements"
  touch "$venv/.complete"
fi

# Dependency collections, one directory per requirements.yml; ainova.infra linked from the source. Galaxy skips a
# collection it finds anywhere on its search path, and Ansible's default paths may already hold the pinned versions
# (the control container) while the run below searches only the cache: the install searches only its target.
# A requirements.yml whose every entry is `type: git` at a commit lists the dependencies too, so they install with
# --no-deps and the Galaxy catalog is never asked; a source locked before that resolves them through Galaxy, as it did.
pins=$collection/requirements.yml
deps=$cache/collections/deps-$(hash12 "$pins")
if [ ! -f "$deps/.complete" ]; then
  install=(collection install -r "$pins" -p "$deps.partial")
  entries=$(grep -cE '^[[:space:]]*-[[:space:]]+name:' "$pins" || true)
  from_git=$(grep -cE '^[[:space:]]+type:[[:space:]]*git[[:space:]]*$' "$pins" || true)
  hint=" (this source installs them through the Galaxy catalog; 'infra update' to a release that pins them by commit)"
  if [ "$entries" -gt 0 ] && [ "$entries" = "$from_git" ]; then install+=(--no-deps); hint=; fi
  rm -rf "$deps.partial"
  mkdir -p "$(dirname "$deps")"
  note "installing the pinned collections into $deps"
  if ! ANSIBLE_COLLECTIONS_PATH=$deps.partial "$venv/bin/ansible-galaxy" "${install[@]}" >/dev/null; then
    rm -rf "$deps.partial"
    die "ansible-galaxy could not install the collections of $pins; nothing was cached$hint"
  fi
  if [ -z "$(ls -A "$deps.partial/ansible_collections" 2>/dev/null)" ]; then
    rm -rf "$deps.partial"
    die "ansible-galaxy installed no collections into $deps.partial"
  fi
  touch "$deps.partial/.complete"
  rm -rf "$deps"
  mv "$deps.partial" "$deps"
fi
own=$cache/collections/ainova-$source_key
mkdir -p "$own/ansible_collections/ainova"
ln -sfn "$collection" "$own/ansible_collections/ainova/infra"
export ANSIBLE_COLLECTIONS_PATH="$own:$deps"

# One private run directory per invocation: the generated files, and the project's variables linked in.
run=$(mktemp -d "$cache/run.XXXXXXXX")
# shellcheck disable=SC2329 # invoked by the EXIT trap
cleanup() {
  rm -rf "$run"
  [ -n "${agent_started:-}" ] && ssh-agent -k >/dev/null 2>&1 || true
}
trap cleanup EXIT
cp -R "$INFRA_BUNDLE/." "$run/"
for dir in group_vars host_vars; do
  [ -d "$INFRA_ANSIBLE_DIR/$dir" ] && ln -s "$INFRA_ANSIBLE_DIR/$dir" "$run/$dir"
done
chmod 700 "$run"
# Named explicitly: Ansible ignores an ansible.cfg in a world-writable directory.
export ANSIBLE_CONFIG=$run/ansible.cfg
export ANSIBLE_LOCAL_TEMP=$run/.ansible-tmp
cd "$run"

if [ "$mode" = syntax ]; then
  status=0
  for playbook in "$run"/*.yml; do
    case $(basename "$playbook") in inventory.yml) continue;; esac
    note "syntax-check $(basename "$playbook")"
    "$venv/bin/ansible-playbook" --syntax-check "$playbook" >/dev/null || status=1
  done
  while IFS= read -r playbook; do
    [ -n "$playbook" ] || continue
    note "syntax-check $playbook"
    "$venv/bin/ansible-playbook" --syntax-check "$INFRA_ANSIBLE_DIR/$playbook" >/dev/null || status=1
  done < "$run/project-playbooks.txt"
  exit "$status"
fi

playbook=${INFRA_PLAYBOOK:-}
case $playbook in
  '') die 'INFRA_PLAYBOOK is not set';;
  bundle:*) playbook=$run/${playbook#bundle:};;
  *) playbook=$INFRA_ANSIBLE_DIR/$playbook;;
esac
[ -f "$playbook" ] || die "missing playbook $playbook"

# Lets the generated site playbook refuse to apply host_base to the machine running Ansible.
[ -r /etc/machine-id ] || die '/etc/machine-id is not readable; run from Linux or WSL'
INFRA_CONTROL_MACHINE_ID=$(cat /etc/machine-id)
export INFRA_CONTROL_MACHINE_ID

if [ -z "${SSH_AUTH_SOCK:-}" ] && [ -n "${INFRA_SSH_IDENTITY_FILE:-}" ]; then
  key=$INFRA_SSH_IDENTITY_FILE
  [ -r "$key" ] || die "INFRA_SSH_IDENTITY_FILE $key is not readable"
  eval "$(ssh-agent -s)" >/dev/null
  agent_started=1
  # From stdin: a key on a Windows drive has open permissions that ssh refuses for a file path.
  SSH_ASKPASS=/bin/false SSH_ASKPASS_REQUIRE=force ssh-add -q - < "$key" || die "could not load $key into the run's ssh-agent"
fi

status=0
"$venv/bin/ansible-playbook" "$playbook" "$@" || status=$?
exit "$status"
