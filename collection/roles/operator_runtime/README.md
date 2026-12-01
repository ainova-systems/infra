# operator_runtime

The Operator runtime (`@ainova-systems/operator`) as the systemd user service `operator@<project>` of a coding
account, one instance per account and project, so a host's provisioning includes the service that runs a
project's agent pipeline. Several hosts can run one project, each instance naming its own `host`.

Supported: Ubuntu 26.04 (default for new hosts) or 24.04, systemd (asserted). Requires `become: true`. Apply
after `dev_workstation` (accounts, Node.js) and after the role that provides the CLIs the jobs call
(`coding_agent_updates` or `agent_workstation`).

## Entry points

| Tasks | Effect |
|---|---|
| `main` | Per account: lingering, `~/.config/operator/<project>.env` and `~/.config/systemd/user/operator@.service`, each instance enabled and started. In `channel` mode also the root-owned updater, the account's update service and timer, and the channel's CLI when the account has none. Idempotent; asserts inputs, platform and unprivileged accounts first. A running daemon is never restarted |
| `check` | Read-only. Lingering; the CLI runs on the service `PATH`; environment files and units equal to the role's templates; every instance enabled and active; in `channel` mode the updater root-owned and current, the timer enabled and active and the last update successful. One assert lists every failed control |

## The CLI belongs to the account

The CLI lives in the account's `~/.local`, never under root, so the account - an agent working in it included -
installs or upgrades it without sudo:

```text
npm install --global --prefix ~/.local @ainova-systems/operator@<version>   # a release
npm install --global --prefix ~/.local <path to a packed or built checkout>   # a local build
systemctl --user restart operator@<project>                                   # the daemon picks it up
```

A restart is safe while jobs run: the daemon releases its leader lease on `SIGTERM` and running jobs are
detached. `operator pause --wait` first lets them end, for a restart of the host.

| `operator_runtime_update_mode` | Who keeps the CLI current |
|---|---|
| `manual` (default) | The account, as above. The role only requires the CLI on the service `PATH` and, when it is missing, fails naming the install command before it changes the account |
| `channel` | A user timer every `operator_runtime_update_interval_hours` installs the release of the npm dist-tag `operator_runtime_update_channel` when it is newer than the installed CLI, then restarts the account's instances (`try-restart`, so a stopped one stays stopped; every instance is tried, and one that fails to restart fails the run and stays failed for the check). An equal or newer local build stays: nothing is downgraded. Switching back to `manual` stops the timer and removes its units |

## Variables

| Variable | Default | Purpose |
|---|---|---|
| `operator_runtime_instances` | `[]` (required) | `{account, project, manifest, host?, env_file?}`: the account that runs `operator@<project>`, the absolute path of the project's `operator.yaml`, `OPERATOR_HOST` (the host its workspaces name; omitted, the machine's host name), and the path of a secrets file the runtime reads (`OPERATOR_ENV_FILE`; the role writes the path only) |
| `operator_runtime_path` | `~/.local/bin`, `~/.dotnet/tools`, system | Service `PATH`: the operator CLI and every CLI a job calls resolve on it; `~/` is the account's home |
| `operator_runtime_update_mode` | `manual` | `manual` or `channel`, above |
| `operator_runtime_package` | `@ainova-systems/operator` | npm package the updater installs |
| `operator_runtime_update_channel` | `latest` | npm dist-tag followed in `channel` mode. Only `X.Y.Z` releases: a tag on a prerelease (`-rc.N`) fails the update run, and an installed prerelease counts as its release |
| `operator_runtime_update_interval_hours` | `4` | Hours between update runs, a divisor of 24; the timer fires at fixed hours and catches up after downtime |
| `operator_runtime_update_randomized_delay` | `1h` | Spread of the update runs |
| `operator_runtime_update_command` | `/usr/local/libexec/operator-runtime-update` | Root-owned updater the timers run as each account |

## Controls

| Control | How |
|---|---|
| Unprivileged accounts | Run fails if an account is root, missing or can run `sudo` |
| No foreign paths | `~/.config`, `~/.config/operator` and `~/.config/systemd/user` must be plain directories; writes into a home, and the check's reads of it, run as the account |
| Secrets | None in the role: the environment file names a secrets file by path, and the runtime reads it |
| Live runs survive | Apply never restarts a daemon; a changed unit or environment takes effect at the next restart |
| No downgrade | The updater compares versions and installs only a newer release |
