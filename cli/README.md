# @ainova-systems/infra

The `infra` command: every host a project owns, from its `infra.yaml`. It reads the manifest and the lock, installs
the pinned Ansible toolchain, generates the inventory, `ansible.cfg` and the apply and check playbooks for one host
per run, and runs them. It also checks that the project conforms, connects the operator to the coding accounts of a
dev host, and edits the manifest when hosts come and go.

```bash
npm install -g @ainova-systems/infra
infra help
infra upgrade        # later: the latest CLI, the same as npm install -g @ainova-systems/infra@latest
```

Node.js 24 or later. Ansible runs on Linux: on Linux the CLI starts its runner directly, on Windows inside WSL
(`wsl.exe`, the default distribution or `INFRA_WSL_DISTRO`). The Linux side needs `bash`, `git`, `python3` with
`venv`, and `ssh`. Nothing is installed into the project: the toolchain lives in `~/.cache/infra` on the Linux side.
The dependency collections come from their repositories at the commits the locked source's
`collection/requirements.yml` pins, with `--no-deps`, so a run never asks the Galaxy catalog; a source locked before
those pins resolves them through Galaxy as it always did. A failed install stops the run and caches nothing.

## The manifest

```yaml
contract: 1                        # the manifest contract; another contract is refused
project: shop                      # lowercase kebab-case
source:
  url: https://github.com/ainova-systems/infra.git   # default; a fork changes the URL only
  version: "^0.5.0"                # ^, ~, >= or exact; infra update locks the newest tag inside it
ansible: ansible                   # group_vars/, host_vars/, the project's own roles/ and playbooks
env:
  file: .env                       # the Git-ignored operator env file (default .env)
  example: .env.example            # its committed example (default <file>.example)
  values: [BACKUP_S3_ENDPOINT]     # further non-secret operator values, read as infra_env.<NAME>
classes:                           # roles every host of a class runs unless it lists its own
  staging: { roles: [host_base, container_engine, compose_host, github_actions_runner] }
hosts:
  shop-staging-01:
    class: staging                 # dev, cicd, preview, staging or production: one per host
    provider: hetzner
    status: active                 # planned, active or retired
    groups: [backups]              # further inventory groups, for group_vars
    secrets:                       # typed without echo, or taken from the environment; every run by default
      - { name: BACKUP_S3_SECRET, runs: [check] }  # check, plan, apply, run
    observed: docs/hosts/shop-staging-01.md   # default <ansible>/observed/<id>.md
  shop-dev-01:
    class: dev
    status: planned
    roles: [host_base, dev_workstation, container_engine, agent_workstation, my_role]
    before: [{ role: my_role, tasks_from: preflight }]               # pre_tasks, tags [always] by default
    after: [{ role: my_role, tasks_from: postflight, tags: [my_role] }]
connect:
  shop1: { host: shop-dev-01, account: coder }    # a coding account of the host: connect logs in as it
  shop2: { host: shop-dev-01, account: helper }
  ops:
    host: shop-staging-01
    account: viewer
    ui: { gatus: 5380, app: 5080 }  # loopback UIs of the host: name -> port, the same port on the operator's 127.0.0.1
    command: ops                    # the PowerShell command infra setup defines as infra connect ops ui --project shop
```

A role name resolves to the project's `roles/<name>` when it exists, else to `ainova.infra.<name>`; a qualified name
(`ns.collection.role`) passes unchanged. Unknown keys, a duplicate, a class used as a group or a host without roles
are refused, with every problem listed at once.

A hook's `tags` select the hook and every task it includes, nested includes too: a hook tagged `always` (the default)
runs on every apply, `--role` included, and one tagged `[my_role]` runs on a full apply and on `--role my_role`.

A connect target's `ui` names loopback UIs of its host. A UI name is lowercase kebab-case and its port an integer
from 1 to 65535; two hosts never share a UI port in one manifest, because the local port is the same as the host's.
`command` needs `ui`, is lowercase kebab-case, is never `dev`, `ui` or `infra`, and names one target. Both keys are
optional: a manifest without them reads as before, so `contract` stays 1.

A target whose `account` is a coding account of its host (`host_base_coding_accounts`, by default
`dev_workstation_accounts`) logs in as that account for every action, with the operator's key, which `host_base`
accepts for it from a root-owned key file ([host_base › Coding accounts](../collection/roles/host_base/README.md#coding-accounts)).
Only a literal list is read there: a templated value counts as no coding account. Any other account (an operations
host's viewer) takes no login: the admin logs in and switches to it with `sudo`, and
`code` refuses it. A `direct` key left from earlier releases still parses and changes nothing: `infra validate`
reports it, and removing it is the whole migration.

## The operator env file

It holds where hosts are and how to reach them, nothing else the CLI reads:

| Name | Meaning |
|---|---|
| `INFRA_<HOST>_ADDRESS` | address of the host (`<HOST>` is the id in upper case, `-` as `_`) |
| `INFRA_<HOST>_PORT` | its SSH port, default 22 |
| `INFRA_<HOST>_ADMIN_USER`, `INFRA_ADMIN_USER` | the admin a run connects as, default `host_base_admin_user` |
| `INFRA_SSH_IDENTITY_FILE` | the admin key: loaded from stdin into a per-run ssh-agent, handed to the operator's ssh |
| `INFRA_<NAME>` | a value `env.values` declares, exposed as `infra_env.<NAME>` |

Any other `INFRA_*` name, and any name that looks like a secret, is refused; names without the prefix are ignored,
so the file can be shared with other tools. Policy - firewall sources, accounts, keys - is reviewed desired state in
the variables, never per operator.

## Commands

| Command | Does |
|---|---|
| `infra init [--project <name>] [--ansible <dir>]` | creates `infra.yaml`, the Ansible directory and `.env.example` |
| `infra update [--ref <tag\|branch\|commit>]` | locks the newest release tag the range accepts, or one ref (testing) |
| `infra upgrade` | installs the latest CLI: `npm install -g @ainova-systems/infra@latest`, from any directory; a project's lock still moves only with `infra update` |
| `infra validate [--ansible]` | conformance (below); `--ansible` adds `ansible-playbook --syntax-check` of every generated and project playbook |
| `infra status` | project, locked source, hosts and targets (never an address) |
| `infra check <host> [--role <r>]...` | read-only: `host_health` and every role's check through `role_checks`, all failures in one report |
| `infra plan <host> [--role <r>]... [--first-apply]` | the apply as `--check --diff`; writes nothing, so `--first-apply` is the dry run of a planned host |
| `infra apply <host> [--role <r>]... [--yes] [--first-apply]` | the apply; asks first unless `--yes`, refuses without a terminal and without `--yes` |
| `infra run <playbook> <host>` | one of the project's own playbooks, top level of its Ansible directory |
| `infra trust <host> [SHA256:<fingerprint>]` | records the ed25519 key the host presents, for Ansible and the operator's ssh, and prints its fingerprint; an unchanged key writes nothing, and a changed key is replaced with a warning naming the old and the new fingerprint (below); with a fingerprint, any other key is refused and nothing is written |
| `infra ssh <host> [-- <command>]` | the admin account |
| `infra connect <target> [connect\|shell\|files\|git\|agents\|repos\|updates\|check\|web <port>\|ui [<ui>]\|code] [--project <p>]` | logs in as the target's coding account; `web` tunnels a loopback port, `ui` lists the target's UIs or opens one (below), `code` opens VS Code Remote SSH as a coding account; the target is the current project's, else the one linked project's that declares it, and `--project` takes only that project's |
| `infra ui [<ui>] [--target <t>]` | every UI of this project and the linked ones, with its target and URL, or opens one: the current project's first, and a name two targets declare needs `--target` |
| `infra link`, `infra unlink [<project>]` | makes the project's targets work from any directory |
| `infra setup` | links the project and keeps marked functions in both PowerShell profiles on Windows: `dev` (`dev <target>` is `infra connect <target>`), `ui` (`infra ui`) and each target's `command` (`infra connect <target> ui --project <project>`, so it opens its own project's UIs from any directory); a re-run rewrites them and removes the project's commands `infra.yaml` no longer names; replaces the per-repository installers' blocks, never an unmanaged definition of these names |
| `infra host add <id> --class <c> [--provider <p>] [--role <r>]...` | declares a planned host: manifest entry, `host_vars/<id>.yml`, its address name in the example |
| `infra host retire <id>`, `infra host remove <id>` | keeps the record of a host that no longer runs; removes one never built or retired |
| `infra render <host> --out <dir>` | writes the generated files for inspection |

Arguments after `--` go to `ansible-playbook`, except `--limit` and `--inventory`, which the CLI owns. A role list
(`--role`) becomes `--tags` for an apply and `role_checks_only` for a check.

### UIs

`infra connect <target> ui <ui>` opens a UI the target declares: when `127.0.0.1:<port>` already listens, it only
opens the browser there, without reading the operator env file. Otherwise it starts the tunnel of `web` - ssh as the
target's login, strict host keys, the address and the admin from the operator env file - opens the browser once the
local port listens, and keeps the tunnel until Ctrl+C. Without a name it lists the target's UIs and their URLs.
`infra ui` does the same by UI name across targets.

Opening a UI prints its URL, and the browser opens only when a person runs the CLI from a terminal. When standard
output is not a terminal (an agent, a script, a pipe), or `INFRA_NO_BROWSER` is set to any non-empty value, no browser
starts and stderr says why; the tunnel behaves the same. After `infra setup`, with `command: ops` on the target `ops`:

```powershell
ops                # lists gatus and app with http://127.0.0.1:<port>/
ops gatus          # opens http://127.0.0.1:5380/, starting the tunnel when nothing listens there
ui gatus           # the same through infra ui; dev ops ui gatus through infra connect
```

### PowerShell

Windows PowerShell and PowerShell 7 drop a bare `--` before npm's `infra.ps1` shim starts the CLI. The documented
forms still work unchanged: without `--`, `infra ssh <host>` takes every word after the host as the remote command,
and `check`, `plan`, `apply` and `run` pass everything from the first argument they do not take themselves (an option
that is not theirs, or a word after the host or playbook) to `ansible-playbook`.

| Form | When |
|---|---|
| `infra plan <host> '--' --help` | The quoted separator reaches the CLI. Needed only when the arguments after it begin with `-h` or `--help`, which the CLI otherwise reads as its own help. |
| `infra plan <host> -- --tags 'host_base,container_engine'` | PowerShell reads an unquoted `a,b` as a list and passes `a b`; quote a comma list. |

## Run guards

- One host per run, always with `--limit`; a retired host is refused.
- A planned host is planned and applied only with `--first-apply`. It becomes `status: active` only after a successful
  apply of every role that was a real run: no `--role`, and nothing after `--` that makes it a dry run, a listing or a
  subset (`--check`/`-C`, `--diff-only`, `--syntax-check`, `--list-*`, `--tags`/`-t`, `--skip-tags`, `--start-at-task`,
  `--step`). Otherwise it stays planned.
- The CLI edits `infra.yaml` as text: a status change rewrites that one value, `host add` and `host remove` insert or
  drop the host's own lines, and every other line stays byte for byte. An edit that would not parse to exactly the
  intended manifest is refused and writes nothing.
- `host_base` is never applied to the machine running Ansible (machine-id comparison, tagged `host_base`).
- Host keys are strict: every connection needs the host's recorded key, and only `infra trust` writes one.
  `infra trust <host>` accepts the ed25519 key the host presents now (trust on first use). When an ed25519 key is
  already recorded for that address and port, the same key writes nothing; a different one prints a warning naming the
  old and the new fingerprint, then replaces every line of that host, the previous file kept as `known_hosts.old`.
  Keys of other types are not the host's recorded key: a host recorded only with those, such as an ecdsa line from an
  earlier `ssh`, gets its ed25519 key recorded as a first contact, without a warning, and those lines stay.
  `infra trust <host> SHA256:<fingerprint>` refuses any other key and writes nothing, so a fingerprint read on the host
  console still guards first contact where that matters.
- An apply of a host with `github_actions_runner` gets short-lived registration and removal tokens from the operator's
  `gh` for the scope its runners register in: the repository or organization that the host's
  `github_actions_runner_scope_url` names in its `group_vars` or `host_vars`, else, when no variable file sets a literal
  value, the project's origin repository. A scope off `github.com` gets no token from `gh`, and
  `GITHUB_ACTIONS_RUNNER_REGISTRATION_TOKEN` or `GITHUB_ACTIONS_RUNNER_REMOVAL_TOKEN` already set in the environment
  wins. The tokens reach that run only, through its environment.
- Declared host secrets are typed without echo, or taken from the environment; they reach the run through its
  environment (on Windows `WSLENV`), never a command line, a file or a log.

## Conformance (`infra validate`)

- The manifest parses, and the lock names the manifest's source and a version its range accepts.
- No file the CLI generates is kept in the project (`site.yml`, `check.yml`, `inventory.yml`, `ansible.cfg`,
  `run.sh`, `requirements.yml`, `requirements.txt`).
- Every host has `host_vars`, every active host a dated observed-state file, and no `host_vars` or `group_vars` entry
  belongs to nothing.
- No variable file or project playbook reads the environment (`lookup('env', ...)`): a value the operator supplies is
  declared in `env.values` and read as `infra_env.<NAME>`. No variable sets connection values or `host_status`, or
  uses `playbook_dir` or `inventory_dir` (`infra_project_root` is the project root).
- The env example exists and both env files keep the contract; the live file is ignored by Git.
- A leftover connect `direct` key, and a `host_base_ssh_extra_users` entry naming a coding account, are reported as
  warnings to remove.

## Variables the CLI sets

| Variable | Value |
|---|---|
| `infra_project`, `infra_project_root` | the project name and its root as the Linux side sees it |
| `infra_env` | the declared `env.values` that are set |
| `infra_class`, `infra_provider`, `host_status` | per host, from the manifest |
| `ansible_host`, `ansible_port`, `ansible_user` | per host, from the operator env file |

## Environment

| Variable | Effect |
|---|---|
| `INFRA_SOURCE_DIR` | runs a local checkout of the source instead of the lock (development; the CLI warns) |
| `INFRA_CACHE` | the Linux-side cache, default `~/.cache/infra` |
| `INFRA_WSL_DISTRO`, `INFRA_WSL_MOUNT_ROOT` | the WSL distribution, and its drive mount root (default `/mnt`) |
| `INFRA_CONFIG_DIR` | where `infra link` records projects (default `%APPDATA%\infra` or `~/.config/infra`) |
| `INFRA_NO_BROWSER` | any non-empty value: opening a UI prints its URL and starts no browser, even from a terminal |
| `INFRA_KNOWN_HOSTS`, `INFRA_WINDOWS_KNOWN_HOSTS` | the files `infra trust` writes instead of `~/.ssh/known_hosts` on the Linux side and, on Windows, the workstation's `%USERPROFILE%\.ssh\known_hosts`; for tests and throwaway checks, since Ansible and ssh still read their defaults |
