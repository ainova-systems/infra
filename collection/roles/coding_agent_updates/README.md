# coding_agent_updates

Coding-agent CLIs (Claude Code, Codex, Cursor Agent; OpenCode on request) that follow a vendor release channel on a
timer, for listed accounts, without restarting a running session. The alternative to the pinned CLIs of
`agent_workstation`: a project that accepts channel updates for its coding agents uses this role, and
`agent_workstation_coding_cli_mode: external` there.

Supported: Ubuntu 26.04 (default for new hosts) or 24.04, x86_64, systemd (asserted). Requires `become: true`.
Apply after `dev_workstation` (accounts) and before `agent_workstation` (its Herdr integrations resolve these
CLIs on the account's `PATH`).

## Entry points

| Tasks | Effect |
|---|---|
| `main` | Installs the updater, its service and timer, one wrapper per command and the account links; runs the first update when none succeeded yet. Idempotent; asserts inputs, platform and unprivileged accounts first. |
| `check` | Read-only. Nothing remains of a CLI taken off `coding_agent_updates_tools`. Managed files root-owned and equal to the role's templates, timer enabled and active, last run successful with no failed CLI, a current selection per CLI, each account's links on the wrappers and each command runnable as the account; one assert lists every failed control. Reports, without failing, the version directories per CLI under `coding_agent_updates_root`. |

## How an update runs

`coding-agent-updates.timer` starts `coding-agent-updates.service` every `coding_agent_updates_interval_hours`
at the full hour (and after downtime). The updater (`coding_agent_updates_command`) takes a lock, then per CLI:

| Kind | Version source | Authenticity |
|---|---|---|
| `github` (Codex, OpenCode) | The repository's latest full release (never a prerelease or draft) | The release asset's published `sha256` digest |
| `apt` (Claude Code) | The candidate of the vendor's signed apt repository for `coding_agent_updates_channel` | Signed repository metadata; the key is trusted only at its pinned fingerprint |
| `cursor` (Cursor Agent) | The version the vendor installer names | HTTPS only: the vendor publishes no digest. The digest of what was fetched is recorded |

| Control | How |
|---|---|
| No download runs as root | Archives are unpacked and debs extracted as `nobody` (maintainer scripts never run); the `--version` smoke test runs as `nobody` |
| Running sessions survive | A new version lands beside the old one under `coding_agent_updates_root`; only `current/<tool>` switches |
| Old versions go | After the updates, every run removes a CLI's older version directories (below) |
| One update path | Wrappers export `coding_agent_updates_wrapper_env`, which turns the vendor self-updaters off |
| System apt untouched | The apt-kind CLI uses the updater's own source list and package lists under `coding_agent_updates_state_dir`; nothing is added to `/etc/apt/sources.list.d` |
| One failure stays local | A failed CLI keeps its previous selection; the run reports the count in `failed-components` and fails |
| No credentials, no repositories | The updater reads no token and touches no checkout |

Each version is a directory `<tool>-<version>` under `coding_agent_updates_root`. After the updates, whether they
succeeded or not, every run removes the version directories of each enabled CLI except:

- the one `current/<tool>` points into;
- the newest `coding_agent_updates_keep_versions` by version order (`sort -V`); the default 2 keeps the current
  selection and the one before it;
- any a running process executes from (its `/proc/<pid>/exe` lies inside), so a session keeps its binary; a later
  run removes that directory once the process has ended.

Only real directories directly under the root are touched, never through a link, and a name that is not
`<tool>-<version>` is left alone. The run prints one line per removed directory and per directory kept in use; a
removal that fails is reported on stderr, does not change the run's result or stop the other removals, and is
retried on the next run.

## Removing a CLI

A CLI taken off `coding_agent_updates_tools` is removed on the next apply, also when its entry is gone from
`coding_agent_updates_sources`: first each account's `~/.local/bin` link to its wrapper (a link pointing anywhere
else, or a file, stays), then its wrappers, `current/<tool>`, its `<tool>.tsv` record in
`coding_agent_updates_state_dir` and every `<tool>-<version>` directory under `coding_agent_updates_root`. A
session already running keeps its open binary until it ends. A command another enabled CLI also links stays. The
check fails while any of these remains.

## OpenCode

OpenCode is supported but not installed by default. OpenCode 2.x starts a background server per account
(`opencode serve --service`) on the fixed address `127.0.0.1:49374`, without authentication. On a host with
several coding accounts the first account's server answers every other account, which can then drive it and act as
that account, and the other accounts cannot start their own. Add `opencode` to `coding_agent_updates_tools` only on
a host with a single coding account, until each account can have a server only it reaches. Removing it from the list
on a host where it ran removes the CLI; a server that is still running stops when its account ends it or the host
restarts.

## Variables

| Variable | Default | Meaning |
|---|---|---|
| `coding_agent_updates_accounts` | `[]` (required) | Accounts whose `~/.local/bin` links to the wrappers; they must exist and hold no sudo rights |
| `coding_agent_updates_tools` | `[claude_code, codex, cursor_agent]` | CLIs kept current: keys of `coding_agent_updates_sources`. `opencode` is supported but off by default ([OpenCode](#opencode)); a CLI taken off the list is removed ([Removing a CLI](#removing-a-cli)) |
| `coding_agent_updates_channel` | `stable` | `stable` or `latest` (selects the Claude Code repository channel; see the table above for the others) |
| `coding_agent_updates_interval_hours` | `4` | A divisor of 24 |
| `coding_agent_updates_randomized_delay` | `"0"` | systemd `RandomizedDelaySec` |
| `coding_agent_updates_keep_versions` | `2` | Version directories kept per CLI, newest by version order; an integer of at least 1. The current selection and versions a running process uses are kept besides |
| `coding_agent_updates_sources` | the four vendors | Per CLI `{kind, ..., executable, commands}`; keys per kind in `defaults/main.yml`, any other key is refused |
| `coding_agent_updates_claude_repo_url`, `_key_url`, `_key_fingerprint` | vendor repository and release key | Signed apt source of the `apt` kind |
| `coding_agent_updates_wrapper_env` | self-update off | Exported by every wrapper |
| `coding_agent_updates_root`, `_state_dir`, `_wrapper_dir`, `_command` | under `/opt`, `/var/lib`, `/usr/local` | Role-owned paths |
| `coding_agent_updates_timeout` | `30min` | Longest run |

The role refuses to run while `agent_workstation_enabled_tools` (when defined) enables one of the same CLIs:
two roles never own one command.

## Example

```yaml
coding_agent_updates_accounts: [coder]
coding_agent_updates_channel: stable
coding_agent_updates_interval_hours: 4
agent_workstation_coding_cli_mode: external
agent_workstation_enabled_tools: [herdr, fresh, lazygit, vscode_cli]
```

A channel is a deliberate update policy, not a floating pin: record it in the project's decisions.
