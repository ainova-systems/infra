# cloudflare_tunnel

The Cloudflare tunnel connector (`cloudflared`) of one remotely managed tunnel as a Compose container on the rootful
daemon of a Docker host, standalone or the single manager of a one-node Swarm. It joins declared Docker networks,
because tunnel routes name containers. The tunnel token is a declared host secret: it reaches the connector only as a
root-only file read with `--token-file`, never in an argument, the environment, the definition or a log. The image is
pinned by digest or follows a tag inside a nightly window, and a new version starts next to the running connector,
which stops only once the new one is ready, so the tunnel is not interrupted. A container another tool started is
replaced only with `cloudflare_tunnel_adopt: true`.

Opt-in: a host that does not list the role is unchanged. Routes, DNS and the Cloudflare account are configured at
Cloudflare; the role runs the connector of a tunnel that already exists there.

## Requirements

| Requirement | Source |
|---|---|
| Ubuntu 26.04 (default) or 24.04, x86_64, systemd | asserted |
| Rootful Docker Engine, Compose plugin >= 2.18, root-owned socket; standalone, or a Swarm of one manager | `container_engine` with `container_engine_mode: rootful` (and `swarm_node` for a Swarm); asserted |
| `curl` on the host (the update script) | `container_engine` installs it |
| The tunnel token as a declared secret of the host | `infra.yaml` `hosts.<id>.secrets` ([below](#token)) |
| `become: true`, gathered facts | the calling play |

Rootless daemons and multi-node Swarms are out of scope. On a Swarm the connector still runs as a plain container
through Compose, never as a Swarm service, so every overlay network it joins must be attachable.

## Entry points

| Tasks | Effect |
|---|---|
| `main` | Asserts inputs, platform, ownership, networks and the token before the first change; writes the token file, the definition and the update script; every change of the container runs the update script. Idempotent. |
| `check` | Read-only. One assert lists every failed control; reports the running version, image and the age of the last refresh. Never reads the token. |

## Variables

| Variable | Default | Meaning |
|---|---|---|
| `cloudflare_tunnel_image` | `""` | Image pinned by digest: `<registry>/<repo>[:<tag>]@sha256:<digest>`, cloudflared 2025.4.0 or later; required unless `cloudflare_tunnel_image_tag` is set, never both |
| `cloudflare_tunnel_image_tag` | `""` | Image followed by tag, `<registry>/<repo>:<tag>` without a digest; turns on [Image refresh](#image-refresh) |
| `cloudflare_tunnel_refresh_window` | `""` | Refresh window, a systemd calendar expression (`OnCalendar=`); required with the tag |
| `cloudflare_tunnel_ready_timeout` | `120` | Seconds a new connector (refresh or apply) has to answer 200 on `/ready` (>= 30) |
| `cloudflare_tunnel_refresh_max_age_hours` | `48` | Hours since the last successful refresh run after which `check` fails (>= 24) |
| `cloudflare_tunnel_state_dir` | `/var/lib/cloudflare-tunnel` | Root-owned 0700 directory of the refresh state |
| `cloudflare_tunnel_name` | `cloudflared` | Container and Compose project name, `[a-z0-9_-]`, at most 53 characters; a new version starts first as `<name>-handover` |
| `cloudflare_tunnel_adopt` | `false` | Replace a container of the same name another tool started, once the role's connector is ready ([Take-over](#take-over)) |
| `cloudflare_tunnel_networks` | `[]` | Existing Docker networks the connector joins besides its own: bridge, or attachable overlay |
| `cloudflare_tunnel_token_env` | `CLOUDFLARE_TUNNEL_TOKEN` | Controller environment variable carrying the token: the name of the host's declared secret |
| `cloudflare_tunnel_metrics_port` | `2000` | Port of the connector's metrics server inside the container, where `/ready` answers; never published |
| `cloudflare_tunnel_extra_args` | `[]` | Extra arguments to `cloudflared tunnel` before `run` (for example `[--protocol, http2]`); arguments naming a token, credential, secret, password or key, and `--metrics`, are refused |
| `cloudflare_tunnel_base_dir` | `/etc/cloudflare-tunnel` | Root-owned 0700 directory of the definition `compose.yml` and the token file `token` (both 0600) |
| `cloudflare_tunnel_log_max_size` / `_log_max_file` | `10m` / `3` | Container log rotation |

```yaml
cloudflare_tunnel_image_tag: registry.example/cloudflared:stable   # the tag the project chose to follow
cloudflare_tunnel_refresh_window: "*-*-* 03..04:00/15:00"
cloudflare_tunnel_networks: [tunnel]
```

A production host takes a version only after another host has run it, by pinning the digest that host runs:

```yaml
cloudflare_tunnel_image: docker.io/cloudflare/cloudflared@sha256:<64 hex>
```

## Token

The token of a remotely managed tunnel (Cloudflare dashboard or API: the tunnel's install command carries it) is a
declared secret of the host, so the CLI asks for it without echo or takes it from the environment:

```yaml
hosts:
  example-host-01:
    roles: [host_base, container_engine, cloudflare_tunnel]
    secrets:
      - { name: CLOUDFLARE_TUNNEL_TOKEN, runs: [apply, plan] }
```

| Case | Effect |
|---|---|
| Given | Written to `<base dir>/token` (root:root, 0600); a changed token restarts the connector the same way as a new version |
| Not given, file present | The file is kept unchanged |
| Neither | The run stops before any change, naming the variable |

The container runs as root inside its namespace so it can read the root-only file, with every capability dropped,
`no-new-privileges` and a read-only root file system. The file is mounted read-only at `/etc/cloudflared/token` and
the connector starts as `cloudflared --no-autoupdate tunnel --metrics 0.0.0.0:<port> run --token-file
/etc/cloudflared/token`. Every task that touches the token is `no_log`; the check reads the file's owner, mode and
size only.

## Behaviour

| Step | Rule |
|---|---|
| Inputs | Asserted first: exactly one of pin and tag, the window parsed by `systemd-analyze calendar` on the host, names, port, paths, arguments; a rootful daemon, standalone or a one-node Swarm manager |
| Ownership | A container of the same name not created by this role stops the run before any change, naming it |
| Networks | Each declared network must exist and be a bridge network or an attachable overlay network; otherwise the run stops before any change, naming it |
| Definition | `compose.yml` reads its image from `CLOUDFLARE_TUNNEL_IMAGE` and its container name from `CLOUDFLARE_TUNNEL_CONTAINER`, which the role and the update script set. The connector joins its own network `<name>_default`, where the host reaches `/ready`, and the declared networks. The container carries the label `infra.identity`, a digest of the definition without the image, and `infra.image-tag` while it follows a tag |
| Change | A connector that is missing, stopped, not this role's, of another identity, on another image, or behind a new token is moved by `/usr/local/libexec/cloudflare-tunnel-update ... switch <image>`. While a connector runs, the new one starts first as `<name>-handover` from the same definition and token; once its `/ready` answers 200 the running connector is replaced by the role's container on the new image, and once that one is ready the handover container goes. A handover that is not ready within `cloudflare_tunnel_ready_timeout` is removed and the running connector is never stopped; the run fails |
| Check mode | Supported on a fresh host: the token file, the first pull and the connector change are reported, nothing is written, pulled or started |

Cloudflare balances a tunnel over every connector that runs its token, so for a moment the tunnel has two connectors
and never none.

## Image refresh

With `cloudflare_tunnel_image_tag`, a timer pulls the tag inside the refresh window and moves the connector to a new
digest with the same handover.

| Part | Rule |
|---|---|
| Timer | `/etc/systemd/system/cloudflare-tunnel-refresh-<name>.{service,timer}`, root-owned; the service runs the update script with `refresh <tag> <state dir>` |
| One run | Pull the tag. Same digest as the running connector: record the run as successful. New digest: `switch` to it |
| Way back | A handover that is not ready leaves the running connector alone. A replaced connector that is not ready brings back the previous digest, kept under the local name `<repo>:previous-<name>` until then, while the ready handover still serves. Either way the failed digest goes to `rejected` and is not tried again until the tag moves; the run fails |
| Record | `<state_dir>/history`, one line per digest taken: `<epoch> <UTC time> <tag> <repo>@sha256:<digest> <first-apply\|refreshed\|rolled-back\|rollback-not-ready>`; the same line goes to the journal (`journalctl -u cloudflare-tunnel-refresh-<name>.service`, the first apply with `-t cloudflare-tunnel-update`). `checked` holds the time of the last successful run |
| Apply | Never moves the image: it runs the last digest in the history. Only with no digest of the tag recorded (the first apply in this mode, or after the tag changed) does it pull the tag and record its digest |
| Leaving | Back on a digest pin, the timer, units and state directory go on the next apply |

Failure modes:

| Failure | Effect | Where it shows |
|---|---|---|
| Registry unreachable, tag gone | Nothing changes; the run fails | journal; `check` once `checked` is older than the threshold |
| New digest never ready | The running connector keeps serving; the digest is rejected until the tag moves; the run fails | journal, `rejected`, `check` after the threshold |
| Previous digest not ready either | `history` records `rollback-not-ready`; the ready handover container keeps the tunnel up | `check` fails at once (handover container, not ready) |
| An update interrupted mid-way | A `<name>-handover` container remains | `check` fails; the next apply removes it |

## Take-over

A connector started by hand or by another tool under the role's name moves over without a gap:

```yaml
cloudflare_tunnel_adopt: true
```

The role's connector starts as `<name>-handover` next to the existing one; once it is ready the existing container is
removed and the role's container takes the name. Its own token argument or file is not reused: the token comes from
the declared secret.

## Check

`tasks_from: check` asserts the definition directory and the definition (root, 0600, equal to the rendered template),
the token file (a root:root 0600 regular file, not empty), the update script (root, 0755, equal to the role's), the
connector (this role's, running, restart `unless-stopped`, on the declared image and identity, reading the token from
the mounted file with `--token-file` and carrying no `--token` argument or token variable, attached to every declared
network), no handover container left, and `/ready` answering 200. For a followed tag: the refresh units equal the
role's, the timer enabled and active, a digest recorded, no failed way back, and the last successful refresh run less
than `cloudflare_tunnel_refresh_max_age_hours` ago. A pinned host has no refresh timer, units or state. It reports the
version from the connector's `/metrics` (`build_info`), the image, and for a followed tag when the digest was taken
and how, and the age of the last successful run.

`/ready` answers 200 once the connector holds a connection to Cloudflare's edge, so a token Cloudflare refuses shows
as not ready. Every probe uses platform tools (`docker`, `stat`, `cat`, `date`, `systemctl`, `systemd-analyze`) and
Ansible's `uri`.
