# 0009 - Hosts rotate their credentials through a sealed store

Date: 2026-12-31
Status: proposed

## Context

The goal is that every credential the hosts of a project use rotates on its own, at the least risk the design allows.
Today none does. The owner creates each credential by hand, keeps it in a local password manager, and types it at a
prompt: `sudo host-collector-token` for the collector's ingest token, a declared host secret for a Cloudflare tunnel
token (decision 0003, item 3), a short-lived registration token for a GitHub Actions runner. A credential that has to
be created, copied and typed again for every change is changed rarely, so a leaked one stays valid for as long as
nobody thinks of it.

A design is acceptable only if it meets four criteria:

- **(a)** No plaintext credential passes through an agent session, the control node or a log.
- **(b)** Credentials of external APIs that can issue tokens, such as Cloudflare tunnels, observability ingest keys
  or GitHub, are issued automatically too, not typed by the owner.
- **(c)** The owner can read any credential later.
- **(d)** Rotation runs with no pipeline that holds remote access to the hosts. In particular, no `infra apply` is
  needed for a rotation.

And it works within these constraints:

- Hosts are not joined to an overlay network, so internal links cannot be authenticated by tailnet identity.
- A self-hosted service is acceptable only on the ops host, the host that already runs the project's monitoring and
  backups and runs no development work and no agents.
- Hosts reach each other only through ports they already expose. Every host can open outbound HTTPS.

## Options considered

| Option | Why it is not the proposal |
|---|---|
| The owner types each credential (today) | Fails (a): the value passes through the owner's clipboard and the control node. Fails (b) and (d): every rotation is manual. |
| The consumer's apply reads its credential from the issuer host through the control node (this PR's first version) | Fails (a): the plaintext passes through the control node's run. Fails (d): a rotation completes only on the next apply. Does not cover (b). |
| Credentials encrypted with sops/age in a git repository | Meets (a) and (c). Fails (d): a rotation needs a writer with push rights and a consumer that applies the change. |
| A one-time-secret relay | Meets (a). Fails (c): a secret read once is gone. |
| A self-hosted secret service (Vault, OpenBao) on the ops host | Every host would need a network path to the ops host, which without an overlay network means exposing it. Unsealing and operating it is heavy for one owner. |
| Overlay network identity or mutual TLS between hosts | An overlay network is ruled out by the constraints. Mutual TLS needs its own certificate authority to rotate and an open port on every issuer. |

## Decision (proposed)

### 1. Every credential is declared, with an issuer and a rotation age

The project manifest lists each credential a host uses: its name, the consumer host, the issuer, its class, its
rotation age and maximum age, the file it is written to and the service restarted after a change. An undeclared
credential is one nobody rotates, so the declaration is the inventory. The syntax belongs to the implementation.

There are three classes of credential:

1. **Issued by a service this project applies**, for example an ingest token accepted by the observability service
   on the ops host. The issuer is that service's host. Rotation is fully automatic.
2. **Issued by an external API**, for example a Cloudflare tunnel token or a GitHub token. The issuer is a *minter*
   on the ops host, which holds one administrative token per provider. Rotation is fully automatic.
3. **Not rotatable by an API**: the minter's own administrative tokens where a provider cannot roll them, the owner's
   recovery key, SSH keys. Rotation stays manual, but the credential is declared and its age is checked, so its expiry
   raises an alert instead of being forgotten.

A provider that can roll a token's value through its API moves the minter's own token from class 3 to class 2. For
GitHub, an App whose installation tokens are issued for an hour at a time is preferred over a personal token.

### 2. Each host has a sealing key; the owner holds a recovery key

- Every consumer host generates an age key pair on its first apply. The private key is a root-only 0600 file and never
  leaves the host. The public key is not secret: apply reads it from the host over SSH, a channel already trusted
  under decision 0006, and gives it to the issuers that serve that host.
- The owner's age recovery key is a recipient of every credential. Its private part stays in the owner's password
  manager, and its public part is in the project. This meets (c).
- Issuers sign what they write and consumers sign what they acknowledge. Both use their SSH host key
  (`ssh-keygen -Y sign`), which the other side already knows through decision 0006. No new signing key is needed.

### 3. A sealed store carries ciphertext only

The store is reached over outbound HTTPS and offers four operations: put, get, list, and acknowledge. Each
credential is one entry, `<consumer>/<name>`, which holds the current version and the consumer's acknowledgement.
The store, the control node, Ansible and any agent see only ciphertext, which meets (a).

A backend must offer:

- Versions with compare-and-set, so a write never silently overwrites a newer one.
- A store-scoped key on the issuer host that creates entries, grants other keys access to them, and revokes those
  grants.
- One key per host that can read and write only the entries granted to it. Without this, any host could delete or
  replace another host's entry.
- Revocation of a key.

[ainoflow](https://docs.ainoflow.io/docs/api) is the first backend, in a store project of its own. It already offers
versions with ETag and If-Match, expiry, a request log, API-issued keys with an expiry, and one-time onboarding
codes. Per-entry grants for a given key are the one missing feature, and they are built in ainoflow, not here. Other
backends stay possible behind the same four operations: an S3 bucket with prefix-scoped keys, or a small service on
the ops host published through a Cloudflare tunnel.

### 4. Onboarding passes one single-use code

A host's own store key is its "secret zero". Apply passes the host a one-time onboarding code, and the host redeems
it for its store key. The only value that crosses the control node is then single-use and short-lived, and the key
it yields reaches only the entries granted to that host, which hold only ciphertext.

### 5. The issuer's timer reconciles; the consumer's timer fetches

Apply only delivers lists, the timers and the store keys. After that it is not involved, which meets (d).

On the issuer, a timer compares each declared credential with the store:

| The store shows | The issuer |
|---|---|
| No entry | Issues the credential, seals it to the consumer and the owner, signs it and puts it |
| A version past the rotation age | Issues a new credential while the old one stays valid, and puts it as the next version |
| A signed acknowledgement of the new version, with a healthy consumer | Revokes the old credential |
| No acknowledgement past the maximum age | Reports the rotation as failed; the old credential stays |
| An entry no longer declared | Revokes the credential and deletes the entry |

On the consumer, a timer lists the host's entries. For a new version it verifies the issuer's signature, refuses a
version lower than the last one applied, decrypts it, writes the file atomically with mode 0600 through the role's
existing token command (for example `host-collector-token --stdin`), restarts the service, and acknowledges with a
signed result. A failed check keeps the old file and acknowledges the failure.

Expand first, contract later is the rule: an old credential is revoked only after the new one is confirmed in use.
A failed rotation therefore leaves the old credential valid for longer, and never breaks the service.

### 6. Failures are visible

The issuer exposes each credential's age, its pending or failed rotation, and the age of every class 3 credential.
Its check fails past a maximum age, and the project's uptime monitor alerts on that state. A rotation nobody
completes is caught by an alert, not by memory.

## Threat model

| Threat | Today | Proposed |
|---|---|---|
| A credential leaks through a person or a tool: clipboard, chat, agent session, log, commit | Likely | Nothing on the way carries plaintext |
| A leaked credential stays valid | Until someone rotates it by hand | Until the next rotation |
| The control node is compromised | Every credential typed there is exposed | No credential passes through it, but it still holds administrative SSH access and can read the files on the hosts. **This design does not defend against that** |
| The store is compromised | Not applicable | Credentials stay sealed. An attacker sees entry names and times and can delete or roll back entries, which the version check and the signatures detect |
| A consumer host is compromised | Its credentials are exposed | The same. Its store key reaches only its own entries |
| The ops host is compromised | Its services are exposed | **Worse**: the minter's administrative tokens are there too. Keep them least-privilege and owned by a dedicated system account |
| An issuer's disk is read at rest | Depends on the host | If a host that boots unattended keeps its disk key on the host itself, its disk encryption does not protect the minter's tokens |
| A host's public key is substituted | Not applicable | Apply reads public keys over SSH, which decision 0006 pins |
| The owner's password manager is lost or stolen | Every credential is exposed | The same: the recovery key opens every entry |
| A bug in the minter, the timers or the signature check | No code | New code that needs tests and checks |
| The store is unavailable | Not applicable | No new credential is issued; current ones keep working |

## Consequences

- Rotation needs neither the owner nor an apply. The owner keeps only class 3 credentials: the recovery key, the
  minter's administrative tokens where a provider cannot roll them, and SSH keys.
- Decision 0003, item 3 still holds for class 3 credentials. A credential declared with a store issuer is no longer
  typed.
- Roles that write a token file today, `host_collector` and `cloudflare_tunnel`, gain a store mode in which the
  consumer's timer writes the file. Their owner-entered mode stays.
- The ops host becomes the most valuable host after the control node, and the threat model says so.

## Open questions

1. **Store backend.** ainoflow is the first backend once it offers per-entry grants. Until then, should a fallback
   (an S3 bucket with prefix-scoped keys) carry the first credentials?
2. **Minter.** The minter runs on the ops host. Which provider comes first, and which providers can roll the minter's
   own administrative token through their API?
3. **Public keys and signatures.** Is reading the sealing key over SSH at apply, with SSH host keys for signatures,
   enough? Or should a host's key be pinned some other way?
4. **Password manager integration.** Should `infra` read class 3 credentials and the recovery key's public part from
   the owner's password manager instead of a prompt?
5. **First issuer.** Which service on the ops host comes first? Can its API create a least-privilege account with two
   valid credentials at once, and report when a credential was last used, which safe revocation needs?
6. **Disk keys of unattended hosts.** Is remote unlock of a host's disk in scope here, or a separate record?
7. **Defaults.** What are the default rotation age and maximum age for each class?
