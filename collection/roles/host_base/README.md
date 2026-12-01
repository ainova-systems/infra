# host_base

Baseline every host gets first: a named admin account with authorized public keys, key-only SSH through
`devsec.hardening.ssh_hardening`, a `ufw` firewall that denies inbound by default with explicit allows,
unattended security updates and time sync through the release's daemon (`chrony` on 26.04,
`systemd-timesyncd` on 24.04).

Supported: Ubuntu 26.04 (default for new hosts) or 24.04 (`meta/main.yml`, asserted before any change). Requires `become: true`.

## Entry points

| Tasks | Effect |
|---|---|
| `main` | Applies the baseline. Idempotent; asserts inputs and platform first. |
| `check` | Read-only. Probes account, keys, sudoers, `sshd -T` (including TCP forwarding), `ufw status`, APT periodic settings, the time daemon, `timedatectl`, the hostname and its `/etc/hosts` line, and the extra packages (`dpkg-query`); one assert lists every failed control. Each admin's `authorized_keys` is read as that admin, only when it is a regular file, for at most ten seconds and 64 KiB: a link, a FIFO or a larger file fails the check without root reading what a link names. |

## Variables

| Variable | Default | Meaning |
|---|---|---|
| `host_base_admin_user` | `""` (required) | Named admin account; never `root`. |
| `host_base_admin_keys` | `[]` (required) | Public keys, `<type> <body>`; a private key fails the assert. |
| `host_base_admin_keys_exclusive` | `true` | `authorized_keys` holds exactly the declared keys. |
| `host_base_admin_shell` | `/bin/bash` | Login shell. |
| `host_base_admin_sudo_nopasswd` | `true` | Passwordless sudo for every admin account through `/etc/sudoers.d/host-base-admin` (validated with `visudo`). The role never sets a password. |
| `host_base_extra_admins` | `[]` | Further admins, one named account per person, never shared: `{name, keys}` (keys default to `host_base_admin_keys`). Each gets the account, its keys, sudo and `AllowUsers`; dropping an entry withdraws sudo and SSH and leaves the account. |
| `host_base_ssh_port` | `22` | SSH port, opened in the firewall. |
| `host_base_ssh_allow_from` | `[any]` | Sources allowed to reach SSH: `any` or addresses/CIDRs; an empty entry stops the run. |
| `host_base_ssh_extra_users` | `[]` | Accounts besides the admin in `AllowUsers`. |
| `host_base_ssh_allow_tcp_forwarding` | `false` | `AllowTcpForwarding`: `false` refuses it, `true` allows it (an editor's remote-SSH extension and `ssh -L` tunnels need it), `local` or `remote` one direction; the check reads `sshd -T`. The strings `"yes"` and `"no"` still work. |
| `host_base_ssh_allow_agent_forwarding` | `false` | Passed to `ssh_hardening`. |
| `host_base_firewall_allow` | `[]` | Inbound allows, each `{port, proto: tcp\|udp, from: any\|<CIDR>}`; an empty `from` stops the run. |
| `host_base_firewall_remove` | `[]` | Allows to delete, same shape. |
| `host_base_firewall_logging` | `low` | `ufw` logging level. |
| `host_base_extra_packages` | `[]` | Further distribution packages, by name (a hypervisor guest agent, for example); installed and checked. The version is the signed distribution archive's, kept current by the security updates. |
| `host_base_auto_updates` | `true` | Security-origin unattended upgrades. |
| `host_base_auto_reboot` | `false` | Reboot automatically when an update needs it. |
| `host_base_auto_reboot_time` | `"03:00"` | Reboot time when enabled. |
| `host_base_hostname` | `""` | Static hostname, also mapped to `127.0.1.1` in `/etc/hosts` (full name, then the short name). Empty leaves both untouched. A provider agent (cloud-init `preserve_hostname`, `manage_etc_hosts`) that rewrites them at boot shows as drift in the check. |
| `host_base_ntp_servers` | `[]` | Time servers; empty keeps the distribution defaults. `systemd-timesyncd`: they replace the distribution servers. `chrony`: they are added in `/etc/chrony/sources.d/host-base.sources` beside the distribution's NTS pools. |
| `host_base_allow_control_node` | `false` | Allow applying to the machine running Ansible. |
| `host_base_supported_os` | Ubuntu 26.04, 24.04 | Platforms the role asserts. |
| `host_base_releases` | 26.04: `sudo-rs`, `chrony`; 24.04: `sudo`, `systemd-timesyncd` | Per release `{sudo, time_daemon}`; a supported release without an entry stops the run. |

Other `ssh_*` variables of `ssh_hardening` may be set in inventory; the ones listed above are passed by
this role and win.

## Safety

- Keys are authorized before SSH is hardened, and firewall allows are written before the inbound deny is
  enabled, so a run never locks out its own connection.
- The first run may connect as the provider's initial account or root; root login is disabled afterwards, so
  later runs connect as a declared admin. A run connecting as any other account is refused: it would take its
  own sudo and SSH away.
- To hand the admin role to another account, run once with the new admin declared and the current one in
  `host_base_extra_admins`, connected as the current one; then run as the new admin without it.
- The role refuses a local connection or a target whose machine ID equals the control node's: remote-access
  and firewall changes are applied from another machine.
- `ufw` keeps a rule until it is deleted; retire an allow through `host_base_firewall_remove`, then drop it
  from both lists once applied.
- Time sync uses the release's daemon from `host_base_releases`. Another time daemon installed (for example
  `systemd-timesyncd` kept on a host upgraded from 24.04 to 26.04) stops the run: installing the declared one
  replaces it, so remove it deliberately or declare it for that release.
- On 26.04, `sudo` is `sudo-rs` (the distribution default); `/usr/sbin/visudo` is its alternative and validates
  the sudoers drop-in.

## Example

```yaml
host_base_admin_user: operator
host_base_admin_keys:
  - ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyBodyOnly
host_base_firewall_allow:
  - {port: 443, proto: tcp, from: any}
```
