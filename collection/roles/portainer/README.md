# portainer

Portainer CE as one Compose container on the rootful daemon of a Docker host, standalone or the single manager of a
one-node Swarm: published on a declared address and port, its data in one named volume, pinned by digest or following
a tag inside a nightly window. Every version change copies the data first and restores it when the new version does
not answer, because Portainer's database upgrade is one-way. A container another tool started is replaced only with
`portainer_adopt: true`.

Opt-in: a host that does not list the role is unchanged.

## Requirements

| Requirement | Source |
|---|---|
| Ubuntu 26.04 (default) or 24.04, x86_64, systemd | asserted |
| Rootful Docker Engine, Compose plugin >= 2.18, root-owned socket; standalone, or a Swarm of one manager | `container_engine` with `container_engine_mode: rootful` (and `swarm_node` for a Swarm); asserted |
| `curl` on the host (the update script) | `container_engine` installs it |
| `become: true`, gathered facts | the calling play |

Rootless daemons, multi-node Swarms and the Portainer agent are out of scope. On a Swarm, Portainer still runs as a
plain container through Compose, never as a Swarm service.

## Entry points

| Tasks | Effect |
|---|---|
| `main` | Asserts inputs, platform, ownership and networks before the first change; writes the definition and the update script; every change of the container runs the update script. Idempotent. |
| `check` | Read-only. One assert lists every failed control; reports the running version, image and the age of the last refresh. |

## Variables

| Variable | Default | Meaning |
|---|---|---|
| `portainer_image` | `""` | Image pinned by digest: `<registry>/<repo>[:<tag>]@sha256:<digest>`; required unless `portainer_image_tag` is set, never both |
| `portainer_image_tag` | `""` | Image followed by tag, `<registry>/<repo>:<tag>` without a digest; turns on [Image refresh](#image-refresh) |
| `portainer_refresh_window` | `""` | Refresh window, a systemd calendar expression (`OnCalendar=`); required with the tag |
| `portainer_answer_timeout` | `180` | Seconds a new version (refresh or apply) has to answer its status API before the previous one and its data return (>= 30) |
| `portainer_refresh_max_age_hours` | `48` | Hours since the last successful refresh run after which `check` fails (>= 24) |
| `portainer_state_dir` | `/var/lib/portainer-refresh` | Root-owned 0700 directory of the refresh state |
| `portainer_name` | `portainer` | Container and Compose project name, `[a-z0-9_-]` |
| `portainer_volume` | `portainer_data` | Named data volume (driver `local`) mounted at `/data` |
| `portainer_adopt` | `false` | Take over an existing volume this role did not create, and replace a container of the same name another tool started when it mounts that volume at `/data` ([Take-over](#take-over)) |
| `portainer_publish_address` | `127.0.0.1` | IPv4 host address the HTTPS port (9443 in the container) is published on |
| `portainer_publish_port` | `9443` | Host port |
| `portainer_networks` | `[]` | Existing Docker networks the container joins besides its own, so a tunnel route can name it: bridge, or attachable overlay |
| `portainer_extra_args` | `[]` | Extra server arguments (for example `--http-disabled`); arguments naming a password, secret, token or key are refused |
| `portainer_docker_socket` | `/var/run/docker.sock` | Daemon socket Portainer manages |
| `portainer_base_dir` | `/etc/portainer` | Root-owned 0700 directory of the definition, `compose.yml` (0600) |
| `portainer_backup_dir` | `/var/lib/portainer-backup` | Root-owned 0700 directory of the data copies |
| `portainer_backup_keep` | `3` | Copies kept, newest first (>= 1) |
| `portainer_log_max_size` / `_log_max_file` | `10m` / `3` | Container log rotation |

Docker publishes ports past `ufw`: give a loopback or private address, and reach a public Portainer through a tunnel
or a VPN instead.

```yaml
portainer_image_tag: docker.io/portainer/portainer-ce:lts
portainer_refresh_window: "*-*-* 03..04:00/15:00"
portainer_publish_address: 127.0.0.1
portainer_publish_port: 9443
portainer_networks: [tunnel]
```

A production host takes a version only after another host has run it, by pinning the digest that host runs:

```yaml
portainer_image: docker.io/portainer/portainer-ce@sha256:<64 hex>
```

## Behaviour

| Step | Rule |
|---|---|
| Inputs | Asserted first: exactly one of pin and tag, the window parsed by `systemd-analyze calendar` on the host, names, address, port, paths, arguments; a rootful daemon, standalone or a one-node Swarm manager |
| Ownership | A container of the same name not created by this role, an existing volume without the role's definition, or a volume of another driver stops the run, naming each, before any change |
| Networks | Each declared network must exist and be a bridge network or an attachable overlay network; otherwise the run stops before any change, naming it |
| Definition | `compose.yml` reads its image from `PORTAINER_IMAGE`, which the role and the update script set; the container carries the label `infra.identity`, a digest of the definition without the image, and `infra.image-tag` while it follows a tag |
| Change | A container that is missing, stopped, not this role's, of another identity or on another image is moved by `/usr/local/libexec/portainer-update ... switch <image>`: stop, copy the data to `portainer_backup_dir/<UTC time>.tar`, start the new container, wait for `https://<address>:<port>/api/system/status` (a `0.0.0.0` publish is read on `127.0.0.1`). No answer within `portainer_answer_timeout`: stop it, restore the copy, start the previous image again, and fail the run |
| Data volume | Created by the role (label `infra.managed-by=portainer`) when missing; declared `external`, so Compose never removes it |
| Check mode | Supported on a fresh host: the volume, the first pull and the container change are reported, nothing is pulled or started |

## Image refresh

With `portainer_image_tag`, a timer pulls the tag inside the refresh window and moves Portainer to a new digest. Set
the window outside working hours; every firing stops Portainer for the time of the copy and the start.

| Part | Rule |
|---|---|
| Timer | `/etc/systemd/system/portainer-refresh-<name>.{service,timer}`, root-owned; the service runs the update script with `refresh <tag> <state dir>` |
| One run | Pull the tag. Same digest as the running container: record the run as successful. New digest: `switch` to it, data copied first |
| Way back | A digest that does not answer brings back the previous digest on the data from before the attempt, kept under the local name `<repo>:previous-<name>` until then. The failed digest goes to `rejected` and is not tried again until the tag moves; the run fails |
| Record | `<state_dir>/history`, one line per digest taken: `<epoch> <UTC time> <tag> <repo>@sha256:<digest> <first-apply\|refreshed\|rolled-back\|rollback-not-answering>`; the same line goes to the journal (`journalctl -u portainer-refresh-<name>.service`, the first apply with `-t portainer-update`). `checked` holds the time of the last successful run |
| Apply | Never moves the image: it runs the last digest in the history. Only with no digest of the tag recorded (the first apply in this mode, or after the tag changed) does it pull the tag and record its digest |
| Leaving | Back on a digest pin, the timer, units and state directory go on the next apply; the data copies stay |

Failure modes:

| Failure | Effect | Where it shows |
|---|---|---|
| Registry unreachable, tag gone | Nothing changes; the run fails | journal; `check` once `checked` is older than the threshold |
| New digest does not answer | Back on the previous digest and its data; the digest is rejected until the tag moves; the run fails | journal, `history` (`rolled-back`), `check` after the threshold |
| Previous digest does not answer either | `history` records `rollback-not-answering`; Portainer stays down until a digest that answers is taken | `check` fails at once |
| The copy cannot be taken | Nothing changes: the previous container starts again; the run fails | journal |

## Take-over

A Portainer started by hand or by another tool moves over with its data: declare its volume and adopt it.

```yaml
portainer_volume: portainer_data
portainer_adopt: true
```

The apply refuses unless the existing container mounts `portainer_volume` at `/data`. It stops that container, copies
the volume, removes the container (never the volume) and starts the role's container on the declared image. When the
new container does not answer, the copy comes back and the previous image starts again under the role's definition.
Keep `portainer_adopt: true` while the volume exists; it only relaxes the ownership guard.

## Check

`tasks_from: check` asserts the definition directory and the definition (root, 0600, equal to the rendered template),
the update script (root, 0755, equal to the role's), the data volume (local), the container (this role's, running,
restart `unless-stopped`, on the declared image and identity, mounting the volume, published on the declared address
and port, attached to every declared network) and that the status API answers. For a followed tag: the refresh units
equal the role's, the timer enabled and active, a digest recorded, no failed way back, and the last successful refresh
run less than `portainer_refresh_max_age_hours` ago. A pinned host has no refresh timer, units or state. It reports
the version the status API names, the image, and for a followed tag when the digest was taken and how, and the age of
the last successful run.

Every probe uses platform tools (`docker`, `stat`, `cat`, `date`, `systemctl`, `systemd-analyze`) and Ansible's `uri`.
