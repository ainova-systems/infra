# 0006 - Host keys: trust on first use, with a warning when a key changes

Date: 2026-12-01
Status: accepted

## Context

`infra trust <host> SHA256:<fingerprint>` recorded a host key only when it matched a fingerprint the operator had read
on the host console. For the hosts an operator builds and reaches on networks they control, finding that fingerprint is
the step that gets skipped or worked around, and it protects only the first connection. A key already recorded was
left as it was, even when the host presented another one: after a rebuild every run failed on the old key until
someone edited `known_hosts` by hand, and nothing said which key had been recorded and which was presented.

## Decision

1. `infra trust <host>` records the ed25519 key the host presents now and prints its fingerprint: trust on first use.
2. Only a recorded key of the same type, ed25519, counts as the host's key. When one is recorded for that address and
   port, the same key writes nothing and says so. A different ed25519 key prints a warning naming the old and the new
   fingerprint, then replaces the host's entry: every line of that host is removed, hashed or not, the new one is
   added, and the previous file is kept as `known_hosts.old`. A host recorded only with keys of other types, such as
   an ecdsa line left by an earlier `ssh`, has no ed25519 key on record: its key is recorded as a first contact, with
   no change warning, and the other lines stay as they are.
3. `infra trust <host> SHA256:<fingerprint>` keeps its strict meaning: any other key is refused and nothing is
   written; a matching key is recorded or replaced as above.
4. Both files follow these rules: the Linux side's `known_hosts`, which Ansible reads, and on Windows the
   workstation's, which the operator's own ssh reads (decision 0004).
5. Connections stay strict (`StrictHostKeyChecking=yes`): `infra trust` is the only command that writes a host key,
   and only when the operator runs it.

## Consequences

- The first contact over a network someone else controls can record that party's key. Where that matters, the
  fingerprint form still checks the key against one read out of band.
- A changed key never passes silently: Ansible and ssh refuse it until `infra trust` runs, and `infra trust` names both
  fingerprints. A host that was not rebuilt or reinstalled is investigated before anyone connects.
- `INFRA_KNOWN_HOSTS` and `INFRA_WINDOWS_KNOWN_HOSTS` point `infra trust` at other files, for tests and throwaway
  checks; Ansible and ssh keep reading their defaults.
