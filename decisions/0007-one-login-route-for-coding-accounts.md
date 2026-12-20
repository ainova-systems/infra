# 0007 - One login route for coding accounts

Status: accepted (2026-12-20)

## Context

A project reached a coding account in one of two ways. Direct: the account was listed in
`host_base_ssh_extra_users`, `dev_workstation` wrote its `~/.ssh/authorized_keys`, and the connect target set
`direct: true`. Indirect: the admin logged in and switched with `sudo -n -iu <account>`. Only direct targets could
open VS Code, editor and terminal transports differed by route, and checks and documentation branched on it: two
ways to set up the same kind of account.

The direct route also let the account change its own login. `~/.ssh/authorized_keys` belongs to the account, so any
process running as it, a misled coding agent included, could append a key and open inbound SSH to an outsider; a
check noticed only on its next run.

## Decision

Every coding account logs in over SSH as itself, and only root changes which keys it accepts.

- `host_base` takes the coding accounts from `dev_workstation_accounts` (`host_base_coding_accounts`), writes each
  one's keys (its `authorized_keys`, else `host_base_admin_keys`) to `/etc/ssh/authorized_keys/<name>`
  (`root:root 0644`), lists it in `AllowUsers` and adds a `Match User` block through `ssh_hardening` with
  `AuthorizedKeysFile /etc/ssh/authorized_keys/%u`. sshd never reads a key file in a coding account's home. Admins
  keep their own setup.
- sshd is reloaded after `sshd -t`, never restarted, when the configuration differs from the one recorded in
  `/var/lib/host-base/sshd-reloaded`; `ssh_hardening`'s restart handler is skipped, which depends on that handler
  being conditioned on `ssh_server_enabled`, as a collection test asserts.
- `infra connect` logs in as a coding account itself for every action. `direct` is no longer read. A target whose
  account is not a coding account takes no login of its own, so the admin still logs in and switches to it with
  `sudo`.
- `host_base`'s check fails when sshd would read a coding account's keys from anywhere else or from a path the account
  can write, when the root-owned file differs from the declared keys or has another owner or mode, or when
  `AllowUsers` lacks the account.

## Consequences

- A project removes `direct:` from `infra.yaml` and the coding accounts from `host_base_ssh_extra_users`; both are
  harmless until then and `infra validate` reports them.
- An account that logged in through `~/.ssh/authorized_keys` keeps that file, unread: a key in it that is not declared
  stops working on the next apply. The role does not delete it, so a host stays recoverable by an earlier release.
- Accounts that are not coding accounts (a deploy account, an operations host's tenants) are unchanged and get no
  login from this. A coding account may not share its name with an admin account or `root`.
- `host_base` reads `dev_workstation_accounts` by default; a project that names its coding accounts otherwise sets
  `host_base_coding_accounts`.
