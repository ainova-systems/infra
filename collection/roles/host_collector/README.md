# host_collector

OpenTelemetry Collector Contrib from the upstream `.deb` at a pinned version and checksum, run as the package's
system service. It sends the host's metrics, and on request its systemd journal and container metrics, over OTLP/HTTP
with basic auth to one receiving organization, and listens on loopback only. Every point carries `host.name`.

Supported: Ubuntu 26.04 (default for new hosts) or 24.04, x86_64, systemd (asserted). Requires `become: true`.

## Entry points

| Tasks | Effect |
|---|---|
| `main` | Writes `/etc/otelcol-contrib/config.yaml` and the service drop-in (`host-collector.conf`: the token file as an optional environment file, `MemoryMax`) before the package, installs the token command, creates the token directory when missing, downloads the pinned `.deb`, verifies its SHA-256, installs it, removes cached packages of other versions, sets the groups of the `otelcol-contrib` account (`systemd-journal` with the journal on, the Docker socket's group with container metrics on; with the journal off `systemd-journal` is removed, and with container metrics off `docker` is removed even while the socket is absent, and the socket's group whenever the socket exists) and runs the service. Never reads or writes the token |
| `check` | Read-only. Package at the pin; service active and enabled with the drop-in and the token file loaded; token file a regular file of `host_collector_token_owner`, mode 0600, with exactly one `OTEL_INGEST_TOKEN=` line; group memberships matching the journal and Docker settings; no listening socket beyond loopback; health endpoint 200; at least one accepted export, read from the collector's own `otelcol_exporter_sent_metric_points`; and no export that lost data in the last ten minutes of the service's current run. Lost means the exporter dropped or rejected the data (`Exporting failed. Dropping data.` or `Rejecting data.`): after a non-retryable error such as a 401 or 403, after its last retry, or with a full sending queue. Only the running service's journal lines count (its `InvocationID`), so a loss of an earlier run, such as the first export without a token or with a wrong one, stops failing the check once the token command restarts the collector. A retry (`Will retry the request after interval`) is not counted, so the retries of the first seconds after a boot do not fail the check while a persistent rejection or a long outage still does. One assert lists every failed control |

## Storing the token

The receiving service account's login is `host_collector_username`; its token is the owner's to enter, once per host
and after every rotation:

```text
sudo host-collector-token
```

It asks for the token without echo, checks it (one line of 16 to 1024 characters from `A-Z a-z 0-9 + / = . _ ~ -`),
writes `OTEL_INGEST_TOKEN=<token>` as the token owner to a new 0600 file beside `host_collector_token_file` and renames
it over that file, then restarts `otelcol-contrib.service`. It never takes the token as an argument and never prints
it. For automation, `--stdin` reads it from a pipe and refuses a terminal, where the token would echo; without that
flag it refuses input that is not a terminal. Writing as the token owner means root never creates or renames a path in
a directory another account controls. The collector runs before the token exists, sends nothing that is accepted, and
the check names the command until the first export is accepted, about one metrics interval after the restart.

## Journal and container metrics

Both are off by default, and each is a decision for the host:

- **Journal** (`host_collector_journal`): the journal can hold personal data (user names, addresses, request
  details), and masking it belongs at the source that logs it, not in the collector. With it on, the collector's
  account joins `systemd-journal` and sends entries from `host_collector_journal_priority` up, with the stream name
  `host_collector_log_stream` as the `stream-name` header of log requests.
- **Container metrics** (`host_collector_docker_stats`): reading the Docker socket means membership in the socket's
  group, and that access is root-equivalent on the host: whoever controls the collector's account can start a
  privileged container. With it on, the role asserts the socket exists and its group is not root, and the collector's
  account joins that group.

Turning either off removes the account from its group again; with Docker stats off, from Docker's `docker` group as well as the socket's, so the access does not survive an apply made while Docker is stopped and its socket absent.

## Variables

| Variable | Default | Purpose |
|---|---|---|
| `host_collector_version` | `0.165.0` | Exact collector release; a pin change and a re-apply move it, up or down |
| `host_collector_sha256` | `dafb5174…df212b4b` (in defaults) | SHA-256 of the release's `otelcol-contrib_<version>_linux_amd64.deb`, as its `.sha256` asset publishes it; changes with the version |
| `host_collector_url` | upstream release asset of the version | Where the `.deb` is downloaded from |
| `host_collector_endpoint` | `""` (required) | OTLP/HTTP base of the receiving organization, e.g. `https://ingest.example.org/api/default`; the exporter appends `/v1/metrics` and `/v1/logs`. `https://` for any host, `http://` only to `127.0.0.1` or `[::1]`; TLS is always verified |
| `host_collector_username` | `""` (required) | The receiving service account's login, `name@domain` |
| `host_collector_token_file` | `/etc/otelcol-contrib/ingest-token.env` | Absolute path of the token file; its directory is created (0700, the owner's) when missing |
| `host_collector_token_owner` | `root` | Account that owns the token file and writes it; an owner other than root keeps the file outside `/etc/otelcol-contrib`, in a directory it can write |
| `host_collector_token_command` | `/usr/local/sbin/host-collector-token` | Root-only command that stores the token and restarts the collector |
| `host_collector_metrics_interval` | `30s` | Interval of the host metrics (cpu, load, memory, paging, disk, filesystem, network, processes) and the container metrics. The cpu scraper sends `system.cpu.time` and `system.cpu.utilization` per core and state (the `cpu` attribute is opt-in since collector 0.157.0, so the role names it), and `system.cpu.logical.count`, which receivers that show a host's CPU percentage and core count read |
| `host_collector_journal` | `false` | Send the systemd journal as logs |
| `host_collector_journal_priority` | `info` | Lowest journal priority sent: `emerg` … `debug` |
| `host_collector_log_stream` | `""` | Stream name sent as the `stream-name` header of log requests, `^[a-z0-9_]+$`; required with the journal on |
| `host_collector_docker_stats` | `false` | Send container metrics from the Docker socket |
| `host_collector_docker_socket` | `/var/run/docker.sock` | The rootful daemon's socket |
| `host_collector_resource_attributes` | `{}` | Attributes upserted on every point and record, string keys and values, e.g. `{deployment.environment: production}`; `host.name` is always set from the operating system |
| `host_collector_memory_mib` | `256` | Memory the collector keeps to (`memory_limiter`); the service's `MemoryMax` is twice this |
| `host_collector_health_endpoint` | `127.0.0.1:13133` | Health endpoint, loopback only |
| `host_collector_telemetry_endpoint` | `127.0.0.1:8888` | The collector's own metrics in Prometheus text, loopback only; the check reads the accepted exports here |

## Controls

| Control | How |
|---|---|
| Authentic package | Downloaded from the upstream release and installed only when it matches the pinned SHA-256 |
| Never the upstream example | Configuration and drop-in exist before the package, whose postinst starts the service; dpkg keeps them |
| Loopback only | No receiver listens; the health and telemetry endpoints are asserted to be `127.0.0.1` or `[::1]`, and the check fails on any listening socket of the collector beyond loopback |
| Token outside Ansible | Entered by the owner on the host without echo, written by its owner account, 0600, loaded by systemd; Ansible and the check never read its value |
| Encrypted transport | `https://` for any receiver; plain `http://` only to loopback; no option turns TLS verification off |
| Bounded memory | `memory_limiter` at `host_collector_memory_mib`, `MemoryMax` at twice that |
| Least privilege | The journal group and the root-equivalent Docker socket group only by explicit setting, removed again when off |
| Delivery | The check fails until an export is accepted, and on any export the running collector lost in the last ten minutes |
