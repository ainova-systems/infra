# k3s_node

One single-node k3s server: the pinned k3s release, checked by SHA-256, with its embedded containerd and no Docker.
The Kubernetes API, the kubelet, NodePorts and the other ports of k3s answer only on loopback, the pod network and
the declared trusted interfaces. Secrets are encrypted in the cluster database and the kubeconfig is root-only. A
pipeline deploys without root, into the listed namespaces only. Listed Deployments follow the newest digest of their
tag inside a nightly window, behind a copy command and with the previous digest brought back when the new one does
not become ready.

Opt-in: a host that does not list the role is unchanged.

## Requirements

| Requirement | Source |
|---|---|
| Ubuntu 26.04, x86_64, systemd | asserted |
| No Docker on the host (`docker.service` absent) | asserted; do not apply `container_engine` |
| No k3s another tool installed | asserted ([Ownership](#ownership)) |
| The data disk mounted, when `k3s_node_data_mount` is set | asserted; a data disk role mounts it first |
| SSH login and TCP forwarding for the pipeline account, when there is one | `host_base_ssh_extra_users: [<account>]`, `host_base_ssh_allow_tcp_forwarding: local`; read by `check` |
| Outbound HTTPS to the release downloads and the image registries | the host's network |
| `become: true`, gathered facts | the calling play |

Multi-node clusters, agents and the embedded etcd are out of scope.

## Entry points

| Tasks | Effect |
|---|---|
| `main` | Asserts inputs, platform, ownership, the data mount and the version step before the first change; installs the port guard, the configuration, the unit and the binary; restarts k3s only when one of them changed and waits for the node to be ready; asserts the secrets encryption; sets up the pipeline account and the image refresh. Idempotent. |
| `check` | Read-only. One assert lists every failed control; reports the version, the node and the last refresh. |

## Variables

| Variable | Default | Meaning |
|---|---|---|
| `k3s_node_version` | `v1.36.8+k3s1` | k3s release ([Version](#version)) |
| `k3s_node_sha256` | the release's | SHA-256 of the release's amd64 binary, from its `sha256sum-amd64.txt`; changes with the version |
| `k3s_node_download_base` | `https://github.com/k3s-io/k3s/releases/download` | Base of the downloads: the binary is `<base>/<version>/k3s` |
| `k3s_node_data_dir` | `/var/lib/rancher/k3s` | Data directory: cluster database, images, `local-path` volumes |
| `k3s_node_data_mount` | `""` | Mount point the data directory lives under (a data disk). Set: apply stops while it is not mounted, and k3s does not start until it is |
| `k3s_node_disable` | `[traefik, servicelb]` | Packaged components switched off: any of `coredns`, `servicelb`, `traefik`, `local-storage`, `metrics-server`, `runtimes` |
| `k3s_node_image_gc_high_percent` / `_low_percent` | `85` / `80` | Image garbage collection of the kubelet: above the high disk usage unused images go until the usage is below the low one |
| `k3s_node_node_port_range` | `30000-32767` | NodePort range, guarded like the other ports |
| `k3s_node_trusted_interfaces` | `[]` | Interfaces besides loopback and the pod network on which the guarded ports answer (a VPN interface) |
| `k3s_node_tls_san` | `[]` | Extra names and addresses in the API certificate, to reach it on a trusted interface |
| `k3s_node_ready_timeout` | `300` | Seconds the node has to become ready after a (re)start (>= 60) |
| `k3s_node_deploy_user` | `""` | Pipeline account ([Deployment access](#deployment-access)); empty: none |
| `k3s_node_deploy_keys` | `[]` | Public keys of the pipeline, `<type> <base64>` |
| `k3s_node_deploy_namespaces` | `[]` | Namespaces the pipeline deploys to; created when missing |
| `k3s_node_deploy_pod_security` | `baseline` | Pod Security level those namespaces enforce: `baseline` or `restricted` |
| `k3s_node_refresh` | `[]` | Deployments that follow their tag ([Image refresh](#image-refresh)) |
| `k3s_node_refresh_window` | `""` | Refresh window, a systemd calendar expression (`OnCalendar=`); required with the list |
| `k3s_node_refresh_ready_timeout` | `600` | Seconds a new version has to become ready before the previous digest comes back (>= 30) |
| `k3s_node_refresh_max_age_hours` | `48` | Hours since the last successful refresh run after which `check` fails (>= 24) |
| `k3s_node_refresh_state_dir` | `/var/lib/k3s-node-refresh` | Root-owned 0700 directory of the refresh state |

```yaml
k3s_node_data_dir: /srv/data/k3s
k3s_node_data_mount: /srv/data
k3s_node_trusted_interfaces: [tailscale0]
k3s_node_deploy_user: deploy
k3s_node_deploy_keys: ["ssh-ed25519 AAAA..."]
k3s_node_deploy_namespaces: [shop]
k3s_node_refresh:
  - namespace: shop
    deployment: web
    image: registry.example.com/shop/web:stable
    copy_command: systemctl start --wait database-copy.service
k3s_node_refresh_window: "*-*-* 03..04:00/20:00"
```

## Behaviour

| Step | Rule |
|---|---|
| Inputs | Asserted first: the version and its checksum, paths, components, thresholds, the port range, interface names, the pipeline account, each refreshed Deployment once, the window parsed by `systemd-analyze calendar` on the host |
| Ports | [Port guard](#port-guard), in place before k3s starts |
| Configuration | `/etc/rancher/k3s/config.yaml` (root, 0600): `secrets-encryption: true`, `write-kubeconfig-mode: "0600"`, the data directory, the NodePort range, `disable`, `tls-san`, the image thresholds as kubelet arguments |
| Unit | `/etc/systemd/system/k3s.service`, written by the role (no install script). `Requires=` the port guard; with a data mount, `RequiresMountsFor=` the data directory and `mountpoint` before every start, so k3s never starts on the system disk underneath an unmounted data disk |
| Binary | `/usr/local/bin/k3s`, downloaded and checked against `k3s_node_sha256` before it replaces the old one |
| Restart | Only when the binary, the configuration or the unit changed; the run waits for the node to be ready. Pods keep running through a restart of k3s |
| Secrets | `k3s secrets-encrypt status` must report the encryption enabled; otherwise the run fails |
| Check mode | Supported on a fresh host: the files and the start are reported, nothing is downloaded or started |

### Version

The declared release is taken on the next apply. It may be a later patch or build of the installed minor release, or
any release of the next minor one; a lower release, or a step over a minor release, stops the run before any change,
naming both versions. Go through each minor release in turn, one apply each. Raise `k3s_node_sha256` with the
version: a download that does not match is refused.

### Ownership

A binary, unit or data directory of k3s without the role's unit is another tool's install: the run stops before any
change. The role takes over nothing; move the workloads to a host it installed.

## Port guard

k3s, kube-proxy and flannel write their own packet rules, and NodePorts are rewritten by destination NAT before any
filter `ufw` writes sees them, so `ufw` cannot close them. The role closes them itself with its own nftables table,
`inet k3s_node_guard`, loaded from `/etc/k3s-node/guard.nft` by `k3s-node-guard.service` before the network and
before k3s ([decision 0009](../../../decisions/0009-k3s-ports-closed-by-an-own-nftables-table.md)).

| Part | Rule |
|---|---|
| Hook | `prerouting`, priority -150: after connection tracking, before destination NAT |
| Passes | Everything arriving on `lo`, the pod network (`cni0`, the flannel interfaces) and `k3s_node_trusted_interfaces` |
| Dropped | New connections from any other interface to TCP 2379-2381 (etcd), 5001 (embedded registry), 6443-6444 (API and supervisor), 10248-10260 (kubelet and component ports), the NodePort range; UDP 8472 (VXLAN), 51820-51821 (WireGuard), the NodePort range |
| Untouched | Every other port, among them a `hostPort` or a LoadBalancer a workload opens on purpose, and `ufw`'s own rules |

The API is reached from outside through an SSH tunnel ([Deployment access](#deployment-access)) or on a trusted
interface with its address in `k3s_node_tls_san`.

## Deployment access

With `k3s_node_deploy_user`, a pipeline deploys without root:

| Part | Rule |
|---|---|
| Account | A system account with no shell (`/usr/sbin/nologin`) and a locked password, home `/var/lib/<account>` |
| Keys | `/var/lib/<account>/.ssh/authorized_keys`, owned by root: each key `restrict,port-forwarding,permitopen="127.0.0.1:6443"`: no shell, no agent, one forward to the API on loopback |
| Identity | Service account `<account>` in namespace `k3s-node-deploy`, with a token; a RoleBinding to the `edit` ClusterRole in each listed namespace. Inside them it creates and changes workloads and reads their secrets; outside them it reads and changes nothing, and it cannot change RBAC |
| Pod Security | Each listed namespace enforces `k3s_node_deploy_pod_security` (label `pod-security.kubernetes.io/enforce`): with `baseline`, a privileged pod, a pod in a host namespace or with a `hostPath` volume is refused, so the pipeline's pods cannot reach root on the node |
| Kubeconfig | `/etc/rancher/k3s/deploy-<account>.yaml` (root, 0600), server `https://127.0.0.1:6443`. Copy it once into the pipeline's secret store |
| Removal | A namespace dropped from the list loses its RoleBinding; the namespace and its workloads stay. An empty key list shuts the account out. An account dropped or renamed (recorded in `/etc/k3s-node/deploy-user`) loses its login, keys, kubeconfig, service account, token and bindings on the next apply |

The pipeline runs `ssh -N -L 6443:127.0.0.1:6443 <account>@<host>` and then `kubectl --kubeconfig <file> apply ...`.

## Image refresh

`k3s_node_refresh` lists Deployments that follow a tag. Each item:

| Key | Meaning |
|---|---|
| `namespace`, `deployment` | The Deployment; a missing one is skipped until the pipeline deploys it, and `check` fails meanwhile |
| `image` | `<registry>/<repo>:<tag>` to follow |
| `container` | The container that runs the image; optional when the Deployment has only one |
| `copy_command` | Optional shell command, run as root before every version change with `K3S_NODE_NAMESPACE`, `K3S_NODE_DEPLOYMENT` and `K3S_NODE_IMAGE` set; the change is skipped when it fails |

A timer (`k3s-node-refresh.{service,timer}`) fires inside `k3s_node_refresh_window` and runs
`/usr/local/libexec/k3s-node-refresh` over the list in `/etc/k3s-node/refresh.list`.

| Part | Rule |
|---|---|
| One run | Pull the tag with `k3s crictl` and read its digest. The digest the Deployment runs (pinned in its spec, or reported by every pod of a Deployment still on the tag) the same: current. Otherwise run the copy command, set the container's image to `<repo>@<digest>` and wait for the rollout |
| Way back | A rollout that does not finish within `k3s_node_refresh_ready_timeout` sets the previous digest again and waits for it. The new digest goes to `rejected` and is not tried again until the tag moves; the run fails |
| Postponed | A failed copy, a failed pull, or pods that report more than one digest (a rollout in progress): nothing changes and the run fails |
| Record | `<state_dir>/<namespace>.<deployment>/history`, one line per digest taken: `<epoch> <UTC time> <namespace>/<deployment> <tag> <repo>@sha256:<digest> <refreshed\|rolled-back\|rollback-not-ready>`; the same goes to the journal (`journalctl -u k3s-node-refresh.service`). `<state_dir>/checked` holds the time of the last run in which every Deployment succeeded |
| Apply | Never moves an image; it writes the script, the list and the units |
| Leaving | With an empty list the timer, units, list, script and state go on the next apply |

A failed run is a failed `k3s-node-refresh.service`. `check` fails at once when a Deployment went back to a digest
that does not become ready either, and when the last successful run is older than `k3s_node_refresh_max_age_hours`.

## Check

`tasks_from: check` asserts the binary (the declared checksum and version), the unit, the configuration (root, 0600)
and the port guard file and unit equal the role's; k3s and the guard enabled and active, the guard table loaded; one
node, ready; the secrets encryption enabled; the kubeconfig root-only; with a data mount, the data directory on it.
With a pipeline account: the account without a shell, its keys equal the role's, its kubeconfig root-only, `sshd -T`
letting it log in and forward, and `kubectl auth can-i` answering yes to creating Deployments in each listed
namespace and no in `kube-system`, to reading its secrets and to creating RoleBindings, and each listed namespace
enforcing the declared Pod Security level. The access of a dropped or renamed account must be gone. With a refresh list: script,
list and units equal the role's, the timer enabled and active, every listed Deployment present, no failed way back,
and the last successful run recent. Without one, no refresh leftovers.

The probes use platform tools (`stat`, `cat`, `systemctl`, `nft`, `findmnt`, `getent`, `sshd -T`, `date`, `tail`)
and, once k3s is installed, the k3s binary itself (`k3s kubectl`, `k3s secrets-encrypt status`): it is what the
check examines.
