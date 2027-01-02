# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Role `k3s_node`: a single-node k3s server with its ports closed from outside by its own nftables table, encrypted secrets, a data directory that waits for its data disk, a pipeline account limited to listed namespaces, and listed Deployments kept on the newest digest of their tag with a copy first and the previous digest restored on failure.
- Role `data_disk`: one whole data volume encrypted as LUKS2 (AES-256, Argon2id), formatted only when empty and asked for, opened at boot by a root-only key file with the owner's recovery passphrase in a second keyslot, mounted as XFS with project quotas; services on it wait for the mount, and `smartd` watches a physical disk on request.

### Changed

- Dependabot opens one grouped pull request per ecosystem and week, so boto3 and botocore move together, and keeps the control container's base image on Python 3.12, offering only its 3.12.x tags and digests; security updates still arrive on their own.
- Dependabot keeps `@types/node` on the major of the oldest Node.js the CLI supports (24), so the typecheck still rejects newer Node.js APIs.
- The control container's base image moves to the current digest of the same `python:3.12.16-slim` tag, rebuilt upstream since 2026-11-06.
- The Python toolchain pins boto3 and botocore 1.45.8 (the AWS SDK the backup-freshness check of `host_health` uses) and ansible-lint 26.11.1.

## [0.7.2] - 2026-12-30

### Security

- The dependency collections, their own dependencies included, install from their repositories at the full commit of each release tag with `--no-deps`, so no run, validation or control-container build asks the Galaxy catalog, and an archive replaced under the same version can no longer reach a run ([decision 0008](decisions/0008-collections-pinned-by-commit-without-galaxy.md)); a project that installs the collection without the CLI copies the new `requirements.yml` entries and adds `--no-deps`. A project locked to an earlier release still installs through Galaxy until `infra update`.
- ansible-core 2.21.7, which fixes CVE-2026-130644 (installing a malicious collection).

### Added

- Dependabot opens weekly version updates for the CLI's npm packages, the collection's Python toolchain, the control container's base image and the GitHub Actions; for ansible-core it offers only patch releases, since 2.21 is the newest line on the container's Python 3.12, and security updates are not held back.

### Fixed

- A collection install that fails, such as a pinned commit the repository no longer serves, stops the run with a message and leaves no partial install in the runner's cache.

## [0.7.1] - 2026-12-23

### Fixed

- `host_collector` sends `system.cpu.time` and `system.cpu.utilization` per core again: collector 0.157.0 made the `cpu` attribute opt-in, so both arrived summed over all cores and receivers showed one core and a negative CPU percentage.

## [0.7.0] - 2026-12-20

### Changed

- OpenCode is no longer installed by default by `coding_agent_updates` or `agent_workstation`, nor its Herdr integration: OpenCode 2.x serves every account of a host from one unauthenticated loopback port, so one account could drive another's agent. A host that used the defaults loses OpenCode on its next apply; add `opencode` back only on a host with a single coding account.
- `coding_agent_updates` and `agent_workstation` remove what they installed for a CLI, tool or Herdr integration taken off their lists (version directories, wrappers, current selection, updater state, command links, the Herdr integration and, for `herdr`, its user unit), and their checks fail while any of it remains.

### Fixed

- `github_actions_runner`: a failed registration or deregistration reports what the command printed on standard error as well as standard output, so a refusal from Compose no longer leaves the message empty after the colon.

## [0.6.0] - 2026-12-20

### Changed

- Every coding account logs in over SSH as itself, on every host, with keys only root can change. `host_base` lists each `dev_workstation` account in `AllowUsers` and has sshd read its keys (its `authorized_keys`, else `host_base_admin_keys`) only from the root-owned `/etc/ssh/authorized_keys/<name>`, never from the account's home, so a process running as the account can no longer add a key. The next apply moves an existing host without a manual step or a moment without login; a key that sits only in the account's own `~/.ssh/authorized_keys` stops working ([decision 0007](decisions/0007-one-login-route-for-coding-accounts.md)).
- `infra connect` logs in as a coding account itself for every action, `code` included; the admin and `sudo` route stays only for a target whose account takes no login. `direct` in `infra.yaml` is no longer read: `infra validate` reports it, and a `host_base_ssh_extra_users` entry naming a coding account, as warnings to remove.
- `host_base` reloads sshd after `sshd -t` instead of restarting it, and only when the configuration changed; it records the configuration it last reloaded in `/var/lib/host-base/`. It refuses a coding account named like an admin account or `root`.
- `host_base`'s check fails when sshd would read a coding account's keys from another file or from a path the account can write, when the root-owned key file differs from the declared keys or is not `root:root 0644`, or when `AllowUsers` lacks the account. `dev_workstation` no longer writes or checks `~/.ssh/authorized_keys`.

## [0.5.15] - 2026-12-20

### Fixed

- `github_actions_runner`: removing a runner that follows an image tag deregisters it from the forge. The removal used to stop with `Deregistration of <name> failed (rc 1)`, because Compose was called without the image the definition reads. Runners pinned by digest were not affected.

## [0.5.14] - 2026-12-19

### Added

- `agent_workstation` can opt all coding accounts into shared Codex approval settings and a minimum project documentation limit, including with externally installed CLIs.

## [0.5.13] - 2026-12-18

### Added

- `agent_workstation` can install Herdr Core (`hc`) alone or alongside Herdr TUI, preserving running consoles and adopting a matching per-account Core installation.

## [0.5.12] - 2026-12-15

### Added

- `portainer` role: Portainer CE on a Docker host, standalone or a one-node Swarm, published on a declared address and port and pinned by digest or following a tag inside a nightly window. Its data is copied before every version change and restored with the previous version when the new one does not answer its status API; an existing container and data volume move over with `portainer_adopt: true`. Hosts that do not list the role are unchanged.
- `cloudflare_tunnel` role: the Cloudflare tunnel connector of a remotely managed tunnel on declared Docker networks, its token a declared host secret that reaches the connector only as a root-only file. A new version, pinned or from a followed tag, starts next to the running connector, which stops only once the new one is ready; `check` fails when the connector is not ready. Hosts that do not list the role are unchanged.

## [0.5.11] - 2026-12-10

### Added

- `github_actions_runner`: `github_actions_runner_cpu_overcommit` lets the runners' CPU limits together exceed the host's vCPUs by a factor, for a host whose runners seldom all work at once. The default `1` keeps the refusal as it was.

## [0.5.10] - 2026-12-09

### Added

- `github_actions_runner`: a runner can follow an image tag instead of a digest pin (`image_tag`, `refresh_window`). A daily timer inside the window moves an idle runner to the tag's new digest, goes back to the previous one when the new image does not start listening, and records every digest taken; `check` reports the digest and fails when no refresh succeeded within 48 hours. Hosts that do not opt in are unchanged.

### Changed

- `host_collector`: the host metrics include `system.cpu.utilization`, so a receiver that shows a host's CPU percentage reads a real value instead of a negative one; `system.cpu.logical.count`, which it reads for the core count, is enabled explicitly rather than left to the collector's default.

### Fixed

- CLI: `infra apply` creates the runner registration and removal tokens for the repository or organization the host's `github_actions_runner_scope_url` names, instead of always for the project's origin repository.
- Contributing: the core pack moved to 0.18.4, whose `git-verify-pr` and `git-review-pr` take their digests from a script instead of computing them by hand.
- Contributing: the guarded merge script reads a standing check to its *Why* line, also across a blank line, so its steps digest agrees with the one core's `git-verify-pr` reports and a fresh `ai:verified` no longer reads as stale.
- `dev_workstation`: a dry run (`infra plan`) of a new host runs through the role and writes nothing. It used to fail at the sudo-rights assert of coding accounts not created yet on Ubuntu 26.04, whose sudo-rs answers `user '<name>' not found`, and then at the signing key download into a directory only the apply creates. It now reports the signing key, Node.js, .NET SDKs, GitHub CLI and account setup a first install adds, and verifies and installs them on the apply as before.
- `dev_workstation`: `dev_workstation_gh_version` installs again, also once a newer gh is out. The role installs the pinned release's `.deb` from GitHub, verified against the release's checksums file, instead of the GitHub CLI apt repository, which serves only its newest release; an apply removes the apt source and pin earlier releases wrote, and the check reports the installed gh version.

## [0.5.9] - 2026-12-09

### Fixed

- CLI on Windows: a run whose output goes to a Git Bash pipe (`infra trust <host> | tail`, `infra check <host> 2>&1 | tail`) no longer stops without a message once WSL starts. WSL gets its own pipes for an output that is not a terminal, and the CLI copies them through. Before, Node exited with an access violation while the Linux half ran on: `infra trust` recorded the key in WSL's `known_hosts` but not in the Windows one that `infra connect` reads.
- `host_collector` README: the `main` row says that with container metrics off the collector account leaves `docker` even while the socket is absent, and the socket's group whenever the socket exists.

## [0.5.8] - 2026-12-03

### Added

- `host_collector` role: OpenTelemetry Collector Contrib from the upstream `.deb` at a pinned version and checksum, sending the host's metrics, and on request its systemd journal and container metrics, over OTLP/HTTP with basic auth to one receiving organization, listening on loopback only. The owner stores the ingest token on the host with `sudo host-collector-token`, which reads it without echo; Ansible never handles it. The check fails until an export is accepted and on any export the running collector lost in the last ten minutes, not on retries that still delivered nor on losses of an earlier run.

## [0.5.7] - 2026-12-02

### Fixed

- `agent_workstation`: the Herdr user unit sets `OOMPolicy=continue`, so when the kernel kills one process in the console for memory, only that process ends; before, systemd stopped the whole unit and every agent session in it. A re-apply reloads the unit without restarting a running console, and the check fails while the loaded unit has another policy.

## [0.5.6] - 2026-12-02

### Fixed

- `coding_agent_updates`: every update run removes the version directories a CLI no longer needs, instead of keeping every version until someone removes it by hand, which filled the root disk within weeks for CLIs that release almost daily. It keeps the version the current selection points into, the newest `coding_agent_updates_keep_versions` (default 2) and any version a running process executes from, which a later run removes once the process has ended; the check reports the version directories per CLI without failing.

## [0.5.5] - 2026-12-02

### Added

- `operator_runtime` role: the Operator runtime as the systemd user service `operator@<project>` of a coding account, with its environment file (manifest, host, `PATH`) and lingering, so a host's provisioning includes the service that runs a project's agent pipeline. The CLI stays in the account's `~/.local`, installed and upgraded by the account itself, or kept on an npm dist-tag by a user timer that never downgrades a newer local build.
- `tailscale` role: the Tailscale client from the vendor's signed repository at a pinned version, with SSH and declared ports allowed on the tailnet interface only, so a host is reached from anywhere through the tailnet while its other networks can be treated as public. The client's netfilter mode is kept off, so `ufw` decides every port the tailnet reaches. The owner joins each host with `sudo tailscale up --netfilter-mode=off`; the check fails while the host advertises a route or an exit node.

### Changed

- Contributing: agents commit and push, merge pull requests and publish releases through the guarded scripts in `intelligence/scripts/`, which the Claude Code settings allow by name without a permission prompt; waiving a success factor with `--skip-factors` still prompts.
- `infra trust <host>` no longer needs a fingerprint: it records the key the host presents and prints its fingerprint, writes nothing for an unchanged key, and replaces a changed key with a warning naming the old and the new fingerprint; `infra trust <host> SHA256:<fingerprint>` still refuses any other key.

### Fixed

- `before` and `after` hooks run their tasks on a role-limited apply (`infra apply <host> --role <r>`) instead of doing nothing: a hook's tags now select every task it includes, nested includes too, not only the include itself.
- `container_engine`: the repository signing key file is trusted only when it holds the pinned key alone; a file with a further primary key after the pinned one is refused, where apt would have trusted that key too.
- `agent_workstation`: the Herdr service loads `dev_workstation`'s toolchain environment (`agent_workstation_herdr_environment_files`), so the agents it starts get `DOTNET_ROOT` and `dev_workstation_environment` like a login shell does; a running console picks it up at its next restart, and the check fails while the loaded unit lacks a listed file.
- `infra ui <ui>` and `infra connect <target> ui <ui>` open the browser only when run from a terminal with `INFRA_NO_BROWSER` unset or empty; from an agent, a script or a pipe they print the URL and state on stderr why no browser opened, instead of opening a browser tab on the operator's machine.
- `dev_workstation`: a pinned Node.js version installs again after NodeSource publishes a newer release: the apt preference names the pinned version instead of the repository, whose package-specific pin outranked the version the apt module requests. GitHub CLI is pinned by version the same way, which selects its pin only while its repository still serves it. Node.js is pinned to 26.14.0.
- `dev_workstation`: GitHub CLI is pinned to 2.106.0, because its repository serves only the newest release and the previous pin no longer installs on a fresh host.
- `collection/scripts/validate.sh` passes in the control container, whose image already holds the pinned collections, instead of failing to resolve them on a fresh checkout.
- The CLI's runner installs the pinned dependency collections into its cache even where Ansible's default collection paths already hold them, as in the control container, instead of leaving the cache empty and every run unable to resolve them; a cache an earlier version left behind is installed again once.
- `compose_host`, `host_base` and `dev_workstation`: the checks read an account's `~/.ssh/authorized_keys` as that account, only when it is a regular file, for at most ten seconds and 64 KiB. In `compose_host` and `host_base` a link there no longer makes root read the file it names into the run's output; in all three a FIFO there no longer stalls the check, and a file larger than 64 KiB fails it; `host_base` now also fails an admin's `authorized_keys` that is a link or another non-regular file.

## [0.5.4] - 2026-12-01

### Added

- Named UIs: a connect target's `ui` names its host's loopback UIs; `infra connect <target> ui [<ui>]` and `infra ui [<ui>] [--target <t>]` list them or open one in the browser through the `web` tunnel, and `infra setup` installs a `ui` shortcut and the PowerShell command a target names with `command`, bound to its project with the new `infra connect --project <p>`.

### Changed

- Contributing: AI agents load this repository's conventions from `AGENTS.md`, and a release lands through a `release/X.Y.Z` pull request.
- Control container: the image installs `gpg` and `gpg-agent` for the collection's signing-key checks; rebuild it from this version.

### Fixed

- `container_engine`: a dry run (`infra plan`, `--check`) on a host where the engine was never installed reports the signing key it would download and the fingerprint it would require and continues, instead of stopping at the missing key file.
- `infra ssh <host> -- <command>` and `infra check|plan|apply|run ... -- <arguments>` work from Windows PowerShell and PowerShell 7, whose npm shim drops the `--`, instead of printing the usage.

## [0.5.3] - 2026-11-16

### Added

- `infra upgrade`: installs the latest CLI, the same as `npm install -g @ainova-systems/infra@latest`.

## [0.5.2] - 2026-11-15

### Added

- `infra plan <host> --first-apply`: the dry run of a planned host's first apply; a plan never writes `infra.yaml`.

### Fixed

- `infra apply --first-apply` sets a host active only after a successful real apply of every role; with `--check`,
  `--diff-only`, a listing or a subset after `--` the host stays planned.
- Edits of `infra.yaml` (status, `host add`, `host remove`) change only their own lines; flow lists such as `[a, b]`
  are no longer restyled to `[ a, b ]` across the whole file.
- Release: a version already on npm is detected through the public registry, and any answer but found or not found
  stops the job; `npm view` failed on the empty token in CI and the job tried to publish over `0.5.1`.

## [0.5.1] - 2026-11-10

### Added

- `infra setup`: links the project and keeps the operator's `dev` shortcut for `infra connect` in both PowerShell
  profiles, replacing the per-repository installers' blocks.
- Host secrets name the runs that need them (`{ name, runs: [check] }`); a plain name still means every run.

## [0.5.0] - 2026-11-10

One repository and one version for the CLI, the collection and the packs (decisions 0001-0005). The repository was
renamed from `infra-ansible`; the packs moved in from `intelligence-infra-packs` with their history.

### Added

- `@ainova-systems/infra`, the `infra` CLI: `infra.yaml` manifest and `infra.lock`; the pinned toolchain from the
  locked source; generated inventory, `ansible.cfg` and per-host apply and check playbooks with their guards;
  `check`, `plan`, `apply`, `run`, `trust`, `ssh`, `connect`, `validate`, `status`, `update`, `host add|retire|remove`,
  `link`, `render`; a runner for Linux and WSL; npm release through trusted publishing.
- `host_base` check: reports the sources the firewall dropped SSH from in the last 24 hours, so a network missing
  from `host_base_ssh_allow_from` shows by name instead of as a client timeout.
- Packs: the `infra` engine reference (`infra-host-install` `references/engines/infra.md`); `host_engine: infra`.

### Changed

- The collection lives in `collection/`, with its Python toolchain pinned in `collection/requirements.txt` and
  `requirements-lint.txt`, which the control container installs. Consumers install it from
  `git+https://github.com/ainova-systems/infra.git#/collection,vX.Y.Z`, or through the CLI.

### Removed

- Packs: the Ansible engine reference (`references/engines/ansible.md`); projects run the CLI instead of a wrapper.

## [0.4.4] - 2026-11-07

### Fixed

- `dev_workstation`: the gh wrapper hands gh the token of the scope that covers the repository's owner, as the Git helpers choose by URL, instead of always the account's gh scope; `GH_SCOPE` names a scope explicitly.

## [0.4.3] - 2026-11-07

### Added

- `host_base_extra_admins`: further admin accounts, one per person, each with its keys, passwordless sudo and `AllowUsers`; the check asserts every one and the exact sudo grant.
- `host_base` refuses a run that connects as an account it does not declare, which would lose its own sudo and SSH.

## [0.4.2] - 2026-11-07

### Fixed

- `host_base`: on a host where `ssh.socket` is required by `ssh.service` (Ubuntu since 23.04), the SSH hardening no longer stops sshd and leaves it unable to start; the socket is disabled and the service enabled first.
- `host_base`: `--check --diff` no longer fails on a host whose admin account the run creates; it reports the keys the apply installs.

### Changed

- README: on a host the roles never applied, `--check` stops at the first role that adds a package source; `host_base` is covered completely.

### Added

- `tests/check-mode-probes.yml`: validation runs role tasks under `--check`.
- `host_base` check: fails when sshd would not start after a reboot (no SSH unit enabled, or the service requires a masked socket).

## [0.4.1] - 2026-11-07

### Fixed

- `agent_workstation`, `swarm_node`: three conditionals that parsed as mappings and failed when the check ran are strings again.

### Added

- `scripts/check-conditionals.py`: validation fails on any conditional that is not a string.

## [0.4.0] - 2026-11-07

### Added

- `coding_agent_updates`: coding-agent CLIs on a vendor release channel (`stable` or `latest`), updated on a timer for listed accounts without restarting running sessions.
- `github_actions_runner_daemon: rootless`: runners in the rootless daemon of `github_actions_runner_account`, with the socket group resolved inside the daemon's namespace and `br_netfilter` persisted.
- `github_actions_runner`: `adopt: true` replaces an idle foreign container that mounts the instance's volume, so registered runners move over without a new registration.
- `github_actions_runner`: per-instance `image` and `env`.
- `github_actions_runner`: CPU and memory limits change in place on a running container; lowering a limit waits for an idle runner.
- `host_base_hostname`: static hostname and its `/etc/hosts` line, set and checked.
- `host_base_extra_packages`: further distribution packages, installed and checked.
- `dev_workstation_accounts`: per-account `home_mode`, `workspace`, `workspace_mode`, `authorized_keys`, `dotnet_tools` and `gh_scope`.
- `dev_workstation_extra_packages`, `dev_workstation_npm_tools` (exact versions, lifecycle scripts disabled) and the non-secret `dev_workstation_environment`.
- `dev_workstation_intelligence_update_mode: channel`: the Intelligence CLI follows an npm dist-tag every `dev_workstation_intelligence_update_interval_hours`.
- `dev_workstation_gh_wrapper`: `gh` authenticates with the account's gh scope token, without a login file or a global token variable.
- `container_engine_rootless_login_env`: login shells of the rootless accounts export `DOCKER_HOST` and `XDG_RUNTIME_DIR`.
- `agent_workstation_coding_cli_mode: external`: another role owns the coding-agent CLIs, and Herdr integrations resolve them on the account's `PATH`.
- `agent_workstation_service_tokens` and `agent-auth service <name>`: hidden-input tokens for services that are not Git forges.
- `agent_workstation`: Herdr starts in the account's workspace.
- `container_engine`, `dev_workstation`: another package source naming a repository of the role with a different keyring stops the run, named in the message.
- `tests/local-probes.yml`: runs the new probes and checks the new derivations and rendered scripts on the control node.

### Changed

- `host_base_ssh_allow_tcp_forwarding` is a boolean, default `false`; `"yes"` and `"no"` still work, and the check reads it from `sshd -T`.
- `github_actions_runner`: containers carry the label `infra.identity`; a runner created by 0.3.x is recreated once, when idle.
- `github_actions_runner`: the check also asserts the mounted socket.
- `agent_workstation`: account entries with unknown keys are refused; `service` is a reserved scope name; `.config/service-tokens` joins the private directories.
- `dev_workstation`: home modes are `0700` or `0750`; `dev_workstation_dotnet_tools` entries are `{name, version}` only.

## [0.3.1] - 2026-11-07

### Fixed

- `container_engine`: the check reads rootless daemons without the role's own helper, so a host the role has not applied yet no longer reports every daemon as down.
- `container_engine`, `host_base`: an empty failure list no longer renders as `None`, which reported a false failure on every passing host and blocked an apply whose packages matched the pin.

## [0.3.0] - 2026-11-07

### Added

- `role_checks`: runs each listed role's check and reports every failed control in one run instead of stopping at the first.
- `tests/local-probes.yml`: runs check probe commands on the control node during validation.

### Fixed

- `host_health`: the disk probe no longer combines `df -P` with `--output`, which GNU df refuses, so free disk is read on every host.

## [0.2.0] - 2026-11-06

### Added

- Ubuntu 26.04 LTS support in every role; it is the default for new hosts, and 24.04 LTS stays supported.
- `host_base_releases`: per-release sudo provider and time daemon (26.04 `sudo-rs` and `chrony`, 24.04 `sudo` and `systemd-timesyncd`); a release without an entry stops the run.
- `swarm_node_python_docker_packages`: per-release `python3-docker` pin (26.04 `7.1.0`, 24.04 `5.0.3`).
- `container_engine` stops rootless mode early when unprivileged user namespaces are restricted and the distribution `rootlesskit` AppArmor profile is missing.
- Credential scopes work on any HTTPS forge: optional `kind` (`github` or `generic`) and `username` per scope, shared by `dev_workstation` and `agent_workstation`.
- Repository rulesets in `.github/rulesets/` protecting `main` and the `v*` release tags.

### Changed

- Token files hold `TOKEN=<token>`; `GH_TOKEN=<token>` files from 0.1.0 still work for `github` scopes, and a file holding both is refused.
- The Git credential helper sends the scope's username (`x-access-token` by default for `github` scopes).
- `agent-auth` validates `github` scopes against the GitHub API (also on GitHub Enterprise hosts) and stores `generic` scopes without an API call unless they declare `validate_url`.
- `agent-auth list` prints each scope's kind and username.
- `dev_workstation` accepts `validate_url` in a scope so both roles take the same list; scope entries with any other unknown key are refused by both roles.
- `host_base_ntp_servers` with `chrony` adds servers beside the distribution's NTS pools.

## [0.1.0] - 2026-11-06

First release: the `ainova.infra` collection.

### Added

- `host_base`: named admin account, key-only SSH through `devsec.hardening.ssh_hardening`, `ufw` default-deny inbound, unattended security updates, time sync.
- `container_engine`: pinned and held Docker Engine, rootful or rootless per account, log rotation, one scheduled prune timer per daemon.
- `github_actions_runner`: self-hosted runners as Compose containers, registered with a run-time token, deregistered on removal.
- `compose_host`: unprivileged deploy account, stack directories and private env-file location for pipeline-driven Compose stacks.
- `swarm_node`: Swarm init or join with cluster ports open to listed peers only.
- `host_health`: read-only uptime, memory, disk, failed units, container engine and backup freshness check.
- `dev_workstation`: per-account Git identity, pinned toolchain, Intelligence CLI and per-organization Git credentials.
- `agent_workstation`: per-account pinned coding-agent CLIs, terminal tools, shared browser and hidden-input credential helper.
- Role contract: `main` applies, `check` only reads; inputs asserted first; versions pinned; secrets `no_log`.
- Control container with pinned ansible-core 2.21.6, ansible-lint 26.11.0 and the `requirements.yml` collections.
- `scripts/validate.sh`: role layout, `latest` and Vault scans, syntax check of `tests/all-roles.yml`, ansible-lint.

## Packs history (`intelligence-infra-packs`)

The packs were versioned in their own repository until 0.5.0.

### [0.2.1] - 2026-11-07

### Added

- Ansible engine reference: how a skill runs the wrapper end to end with no command typed by the owner.
- Profile key `host_trust`: records a new host's SSH key after an out-of-band fingerprint check.

### [0.2.0] - 2026-11-06

### Added

- `@ainova-systems/infra-host`: profile key `host_engine` (`ansible` or `none`), read by `infra-host-check`, `infra-host-install`, `infra-host-upgrade` and `infra-host-refresh`.
- `@ainova-systems/infra-host`: Ansible engine reference in `infra-host-install` `references/engines/ansible.md`: always limited, check-and-diff before apply, tags for partial runs, serial rollout for staging and production, pinned versions, run-time secrets with `no_log`, read-only check play, no remote-access changes to the control node.

### [0.1.0] - 2026-11-06

First release: six layer packs.

### Added

- `@ainova-systems/infra-core`: the `infra-discipline` rule, `infra-init` (profile and generated environments rule), `infra-audit`, and the profile and environments templates.
- `@ainova-systems/infra-host`: `infra-host-create`, `infra-host-check`, `infra-host-install`, `infra-host-refresh`, `infra-host-upgrade`, with a provider-neutral host control contract.
- `@ainova-systems/infra-platform`: `infra-runner-change`.
- `@ainova-systems/infra-stack`: `infra-stack-check` and `infra-stack-deploy`, with Compose, Swarm and k3s runtime references selected per environment class.
- `@ainova-systems/infra-release`: `infra-release-promote` and `infra-preview`.
- `@ainova-systems/infra-operator`: `infra-operator-slot` and `infra-operator-check`.
- Registry `index.yaml`, `scripts/validate-pack.sh` and its CI workflow.
- `docs/design.md` accepted, with the draft's open questions resolved.
