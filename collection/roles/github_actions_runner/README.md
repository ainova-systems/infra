# github_actions_runner

Self-hosted GitHub Actions runners as containers: one Compose project per instance, a pinned image, per-instance
labels and CPU/memory limits, one data volume per instance, on the rootful daemon or on one account's rootless
daemon. A runner registers once, from a short-lived token given at run time; the token is never written to the
host, the definition or the repository.

Forge-specific by nature: registration uses the GitHub runner's `config.sh`. Everything else (Compose, volumes,
limits, guards) is plain Docker.

## Requirements

| Requirement | Source |
|---|---|
| Ubuntu 26.04 (default) or 24.04, x86_64, systemd | asserted |
| `rootful`: Docker Engine, Compose plugin >= 2.18, root-owned socket | `container_engine` with `container_engine_mode: rootful`; asserted |
| `rootless`: the account's rootless daemon answering on `/run/user/<uid>/docker.sock`, Compose >= 2.18, account without sudo rights | `container_engine` with the account in `container_engine_rootless_accounts`; asserted |
| `community.docker` collection | collection `requirements.yml` |
| `become: true`, gathered facts | the calling play |

## Daemon modes

| | `rootful` (default) | `rootless` |
|---|---|---|
| Daemon | System daemon | Daemon of `github_actions_runner_account` |
| Docker commands of the role | As root | As the account, clean environment, `DOCKER_HOST` of its socket; Compose tasks through `become_user` (the role installs `acl`) |
| Socket in each runner | `github_actions_runner_docker_socket` | `/run/user/<uid>/docker.sock` |
| Socket group a runner joins | The socket's group on the host | The socket's group inside the daemon's namespace, from the listening daemon's GID map (`SO_PEERCRED`, exact while nested daemons of jobs run); the listening daemon must be the account's |
| Definitions | `root:root`, directories 0700, files 0600 | `root:<account group>`, directories 0750, files 0640: the account reads them and cannot change them |
| Volume files (`.runner`, `.credentials`) | Read as root under the daemon's data root | Read as the account: the volume lies under the account's home, which root never follows |
| Kernel | - | `br_netfilter` loaded and persisted in `/etc/modules-load.d/github-actions-runner.conf` (root, 0644; `github_actions_runner_bridge_netfilter`): a rootless daemon cannot load it, and nested Docker networking in jobs needs it |

A rootless runner shares the account's Docker authority: through the socket a job starts containers as that
account and reaches every file the account's daemon reaches. It is not an isolation boundary from the account, so
the account holds no sudo rights (asserted) and carries only what its runners may touch. A container's privilege
flag inside a rootless daemon grants no host root. CPU and memory limits need the cgroup controllers delegated to
the account's user manager (the Ubuntu default); without them the container does not start.

## Variables

| Variable | Default | Meaning |
|---|---|---|
| `github_actions_runner_daemon` | `rootful` | `rootful` or `rootless` ([Daemon modes](#daemon-modes)) |
| `github_actions_runner_account` | `""` | `rootless` only (required there, empty for `rootful`): the account whose rootless daemon runs the runners; must be in `container_engine_rootless_accounts` when that is defined |
| `github_actions_runner_bridge_netfilter` | `true` | `rootless` only: load and persist `br_netfilter` |
| `github_actions_runner_scope_url` | `""` (required) | Repository (`https://<host>/<owner>/<repo>`) or organization URL |
| `github_actions_runner_group` | `""` | Organization runner group; empty is the default group |
| `github_actions_runner_image` | `""` | Image pinned by digest: `<registry>/<repo>[:<tag>]@sha256:<digest>`; required unless every instance sets `image` or follows a tag |
| `github_actions_runner_image_tag` | `""` | Image followed by tag, `<registry>/<repo>:<tag>` without a digest; non-empty turns on [Image refresh](#image-refresh) for every instance that does not set its own `image_tag` |
| `github_actions_runner_refresh_window` | `""` | Refresh window: a systemd calendar expression (`OnCalendar=`) of the times a refresh is tried; required with `image_tag` |
| `github_actions_runner_refresh_listen_timeout` | `300` | Seconds a refreshed container has to log `Listening for Jobs` before the previous digest comes back (>= 30) |
| `github_actions_runner_refresh_max_age_hours` | `48` | Hours since the last successful refresh run after which `check` fails (>= 24) |
| `github_actions_runner_state_dir` | `/var/lib/github-actions-runner` | Root-owned directory of the refresh state, one `<name>/` per following instance |
| `github_actions_runner_instances` | `[]` | Instances; keys below |
| `github_actions_runner_common_labels` | `[]` | Labels added to every instance (a per-host routing label) |
| `github_actions_runner_base_dir` | `/etc/github-actions-runner` | Root-owned directory, one `<name>/compose.yml` per instance; modes per [Daemon modes](#daemon-modes) |
| `github_actions_runner_docker_socket` | `/var/run/docker.sock` | `rootful` only: socket mounted into runners; its group is read on the host |
| `github_actions_runner_data_path` | `/home/runner/actions-runner` | Runner directory in the image; the data volume mounts here |
| `github_actions_runner_identity_env` | `{url: GITHUB_REPOSITORY_URL, name: RUNNER_NAME, labels: RUNNER_LABELS}` | Variable names the image entrypoint reads |
| `github_actions_runner_extra_env` | `{}` | Extra non-secret container environment; secret-looking keys are refused |
| `github_actions_runner_cpu_overcommit` | `1` | Factor the CPU limits together may reach over the host's vCPUs (>= 1). A limit is a ceiling, not a reservation, so a host whose runners seldom all work at once takes more than 1; no single limit exceeds the vCPUs |
| `github_actions_runner_memory_reserve_mb` | `4096` | Host memory kept free when every runner peaks |
| `github_actions_runner_registration_token_env` | `GITHUB_ACTIONS_RUNNER_REGISTRATION_TOKEN` | Controller variable carrying a registration token |
| `github_actions_runner_removal_token_env` | `GITHUB_ACTIONS_RUNNER_REMOVAL_TOKEN` | Controller variable carrying a removal token |
| `github_actions_runner_token_prompt` | `true` | Hidden prompt when a needed token variable is empty; `false` fails instead |
| `github_actions_runner_replace_registration` | `false` | Pass `--replace`: take over a live registration with the same name |
| `github_actions_runner_log_max_size` / `_log_max_file` | `10m` / `3` | Container log rotation |
| `github_actions_runner_wait_timeout` | `60` | Seconds to wait for a started container |

Instance keys (no others are accepted):

| Key | Default | Meaning |
|---|---|---|
| `name` | required | Runner and container name, `[a-z0-9-]`, unique within the scope |
| `labels` | required | Custom labels; the runner adds `self-hosted`, OS and architecture |
| `cpus` | required | CPU limit |
| `memory` | required | Memory limit in MiB (>= 1024); swap disabled |
| `state` | `present` | `present` registered and running, `stopped` registered and stopped, `absent` removed |
| `volume` | `<name>-data` | Data volume holding `.runner`, `.credentials` and the work directory |
| `adopt` | `false` | Take over an existing volume this role did not create, and replace an idle foreign container of the same name that mounts it ([Migration](#migration)) |
| `image` | `github_actions_runner_image` | Image of this instance, pinned by digest; not set together with a non-empty `image_tag` |
| `image_tag` | `github_actions_runner_image_tag` | Image this instance follows by tag ([Image refresh](#image-refresh)); `""` pins it by digest |
| `refresh_window` | `github_actions_runner_refresh_window` | Refresh window of this instance |
| `env` | `{}` | Non-secret environment of this instance, merged over `github_actions_runner_extra_env`; secret-looking keys are refused |
| `deregister` | `true` | On `absent`, remove the forge registration first |
| `purge` | `false` | On `absent`, also delete the volume and definition |

```yaml
github_actions_runner_scope_url: https://github.com/example-org/example-repo
github_actions_runner_image: ghcr.io/example-org/runner:1.0.0@sha256:<64 hex>
github_actions_runner_common_labels: [vm-example-01]
github_actions_runner_instances:
  - {name: example-build-01, labels: [build], cpus: 4, memory: 8192}
  - {name: example-build-02, labels: [build], cpus: 4, memory: 8192, env: {PLAYWRIGHT_BROWSERS_PATH: /opt/browsers}}
```

Rootless, in the daemon of the account `developer` (`container_engine_rootless_accounts: [developer]`):

```yaml
github_actions_runner_daemon: rootless
github_actions_runner_account: developer
github_actions_runner_scope_url: https://github.com/example-org/example-repo
github_actions_runner_image: ghcr.io/example-org/runner@sha256:<64 hex>
github_actions_runner_common_labels: [vm-example-01]
github_actions_runner_instances:
  - {name: example-build-01, labels: [build], cpus: 4, memory: 8192}
```

## Behaviour

| Step | Rule |
|---|---|
| Inputs | Asserted first: scope URL, digest pin (or followed tag and refresh window, the window parsed by `systemd-analyze calendar` on the host), names, labels, limits, states; total CPUs within the host's vCPUs times `github_actions_runner_cpu_overcommit`, total memory plus reserve within host memory |
| Ownership | A container of the same name not created by this role, or an existing volume without a definition, stops the run; `adopt: true` takes a volume over deliberately and replaces an idle foreign container that mounts it at `github_actions_runner_data_path` (any other foreign container still stops the run) |
| Stored registration | `.runner` and `.credentials` in the volume mean registered. A partial pair (outside removal), or a `.runner` naming another runner or scope, stops the run; `absent` with `purge: true` clears a partial pair |
| Registration | Only for a volume with no stored registration. `config.sh` runs in a throwaway container; the token goes module payload, then stdin, then `ACTIONS_RUNNER_INPUT_TOKEN` inside that container. Never an argument, a file, the container definition or the host environment. All token tasks are `no_log` |
| Restart, redeploy | Use the stored registration; no token needed |
| CPU and memory | Changed in place (`docker update`) on the running container: the container carries the label `infra.identity`, a digest of its definition without the limits, and keeps running while only the limits differ. Any other change recreates it |
| Busy runner | A running `Runner.Worker` blocks any change that would recreate, replace, stop or remove the container, or lower a limit; raising a limit in place goes ahead. Apply again when idle |
| `stopped` | Registered, container stopped, volume kept |
| `absent` | Stop, deregister with a removal token (unless `deregister: false`), remove the container. The volume and definition stay unless `purge: true` |
| Check mode | Supported; registration and deregistration are skipped and reported |

Labels and the runner group are applied at registration. Changing `labels` later changes the container
environment only; relabel through the forge API, or deregister and register again.

Tokens are created at the forge for the scope (repository or organization settings, or its REST API:
`.../actions/runners/registration-token` and `.../actions/runners/remove-token`). Both expire within an hour.
One registration token serves every new instance of a run.

```bash
GITHUB_ACTIONS_RUNNER_REGISTRATION_TOKEN=... ansible-playbook site.yml --limit <host> --tags github_actions_runner
```

Prefer the hidden prompt or an environment variable set only for that command; never put a token in inventory,
`host_vars`, a vault file or an `.env` file tracked by Git.

## Image refresh

By default every instance runs the digest it is pinned to, and a new image reaches the host only when the pin
moves. An instance with an `image_tag` follows that tag instead: a timer pulls the tag inside the refresh window
and moves the runner to the new digest while no job runs. Opt in per instance, or for every instance through the
role default:

```yaml
github_actions_runner_image_tag: ghcr.io/example/runner:nightly
github_actions_runner_refresh_window: "*-*-* 02..04:00/10:00"   # every ten minutes from 02:00 to 04:50
github_actions_runner_instances:
  - {name: example-build-01, labels: [build], cpus: 4, memory: 8192}
  - {name: example-build-02, labels: [build], cpus: 4, memory: 8192, image_tag: "", image: "ghcr.io/example/runner@sha256:<64 hex>"}
```

Set the window outside job hours, as an expression that fires repeatedly inside it: a busy runner is tried again
at each firing until the window ends, then the next day. A missed firing is not caught up after a reboot.

| Part | Rule |
|---|---|
| Timer | `/etc/systemd/system/github-actions-runner-refresh-<name>.{service,timer}`, root-owned. The service runs `/usr/local/libexec/github-actions-runner-refresh` as root against the rootful daemon, or as `github_actions_runner_account` against its rootless daemon (`User=`, the account's `DOCKER_HOST`) |
| One run | Pull the tag. Same digest as the running container: record the run as successful. New digest and a `Runner.Worker` process in the container (or its processes cannot be listed): leave it for the next firing. New digest and idle: recreate the container on the new digest with the same definition, data volume and registration, and wait for `Listening for Jobs` |
| Way back | A container that does not log `Listening for Jobs` within `github_actions_runner_refresh_listen_timeout` goes back to the previous digest, kept under the local name `<repo>:refresh-previous-<name>` until then. The failed digest goes to `rejected` and is not tried again until the tag moves; the run fails |
| Disk | The replaced image is removed only after the new one listens |
| Record | `<state_dir>/<name>/history`, one line per digest taken: `<epoch> <UTC time> <tag> <repo>@sha256:<digest> <first-apply\|refreshed\|rolled-back\|rollback-not-listening>`; the same line goes to the journal (`journalctl -u github-actions-runner-refresh-<name>.service`, the first apply with `-t github-actions-runner-refresh`). `checked` holds the time of the last successful run. Rootless, the directory belongs to the account and the role reads it as the account |
| Apply | Never moves the image: the definition reads its image from `GITHUB_ACTIONS_RUNNER_IMAGE`, which the role sets to the last digest in the history. Only with no digest of the tag recorded (the first apply in this mode, or after `image_tag` changed) does it pull the tag and record its digest. The digest is not part of `infra.identity`; the label `infra.image-tag` is, so changing the tag recreates the container |
| Leaving | An instance back on a digest pin, or `absent`, loses its timer, units and state directory on the next apply; the script goes when no instance follows a tag. A pinned definition is byte for byte the one of a host that never opted in |

Failure modes:

| Failure | Effect | Where it shows |
|---|---|---|
| Registry unreachable, tag gone | Nothing changes; the run fails | journal; `check` once `checked` is older than the threshold |
| Runner busy for the whole window | Nothing changes; tried the next day | journal; `check` after the threshold |
| New digest does not listen | Back on the previous digest; the digest is rejected and its image kept until the tag moves, so a later firing's pull downloads nothing, then removed once a new digest is taken; the run fails | journal, `history` (`rolled-back`), `check` after the threshold |
| Previous digest does not listen either | `history` records `rollback-not-listening` with the previous digest, its local name stays; the runner stays down until a refresh takes a digest that listens | journal; `check` fails at once, naming the rollback |
| A job starts in the seconds between the idle check and the stop | That job is cancelled | the job at the forge |

## Migration

Runners registered by another tool move over without a new registration: declare each with its existing
`volume` and `adopt: true`. The probe reads the volume's `.runner` and refuses unless `agentName` is the instance
name and `gitHubUrl` the scope URL. An existing container of the same name that mounts that volume at
`github_actions_runner_data_path` is stopped and removed while idle (`--check` reports it), its named volume is
kept, and the role's container starts from the stored registration with no token. Keep `adopt: true` while the
volume exists; it only relaxes the ownership guard for that volume. Definitions or units the earlier tool left
on the host are its own cleanup.

```yaml
github_actions_runner_instances:
  - {name: example-build-01, labels: [build], cpus: 4, memory: 8192, volume: example-build-01_runner-data, adopt: true}
```

## Image contract

The image must:

- run as an unprivileged user and keep the GitHub runner (`config.sh`, `run.sh`) in `github_actions_runner_data_path`,
  so an empty named volume is populated from the image on first mount;
- provide `/bin/sh`;
- start the listener from a stored `.runner`/`.credentials` with no token present.

The role passes the scope URL, runner name and labels in `github_actions_runner_identity_env` for images that log them.

## Check

`tasks_from: check` asserts the daemon (rootful, or the account's rootless daemon behind its own socket, with
the account unprivileged), `br_netfilter` loaded and persisted for `rootless`, and per instance: the definition
exists with the mode's owner, group and mode and matches the rendered template; the volume exists and holds a
registration of this name and scope; the container is this role's, running (or stopped for `stopped`), on its
pinned image, unprivileged, with the declared CPU and memory, no swap, the mode's socket and socket group and its
own volume. For `absent`: no container, no stored registration, and with `purge` no volume or definition.

For an instance that follows a tag: the refresh script and units equal the role's, the timer enabled and active,
a digest of the tag recorded and the container on it, and (state `present`) the last successful refresh run less
than `github_actions_runner_refresh_max_age_hours` ago. It reports the digest, when it was taken and how, and the
age of the last successful run. A pinned or absent instance has no refresh timer, units or state; no script
remains when no instance follows a tag.

Every probe uses platform tools (`docker`, `stat`, `cat`, `date`, `systemctl`, `systemd-analyze`, `python3`,
`runuser`), never a file a role installs.

Not asserted from the host: online status at the forge, registered labels, job acceptance.
