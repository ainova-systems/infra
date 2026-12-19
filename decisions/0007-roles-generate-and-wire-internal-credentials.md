# 0007 - Roles generate and wire a host's internal credentials

Date: 2026-12-09
Status: proposed

## Context

Every credential a role needs is entered by the owner today. `host_collector` is the current example: the owner
creates a service account in the receiving observability service by hand, copies its token, and types it on each
collector host with `sudo host-collector-token`. That is right when the other end belongs to someone else, a SaaS
receiver or GitHub, because only its owner can issue the credential. It is wasted work, and a source of mistakes,
when both ends are hosts this project applies: the receiving service runs on one of the project's own hosts, and the
owner copies a secret from one host the project controls to another. Each copy is a manual step no check covers, a
secret on a clipboard, and one more thing to redo when either host is rebuilt.

## Decision (proposed)

1. **Two kinds of credential.** An *internal* credential connects two things this project applies; an *external*
   one is issued by a party the project does not apply. Roles generate and wire internal credentials themselves.
   External credentials stay entered by the owner, as today (decision 0003). A role offers generation as an opt-in
   mode, so a host that does not opt in behaves exactly as today.

2. **Generated on the issuing host, by the issuing role.** The role of the service that accepts the credential (the
   *issuer*, for example the observability service's role) creates it, on its own host, only when absent:
   - At first install it generates the service's bootstrap administrator secret from the kernel's random source into
     a root-only file (mode 0600) in the role's state directory. That secret never leaves the issuer host and is used
     only by the role, against the service's local API.
   - For each consumer it is asked to serve - a list in its role variables, one entry per consumer host - it creates
     one service account with the least privilege the consumer needs (ingest only, one stream), and a random
     credential for it, stored beside the bootstrap secret. One account per consumer host, so revoking one host never
     touches another.

3. **Which secret leaves a host.** Only a consumer's own credential, and only to that consumer. When the consumer
   runs on the issuer host, nothing leaves it: the consumer role reads the credential from the issuer's state file. For
   a consumer on another host, the consumer's apply obtains its credential from the issuer host, by the path open
   question 1 chooses, and writes it to its own token file (mode 0600, the same file `host_collector` uses today). The
   value is handled with `no_log` and never written to the project, the lock, the operator env file or a log.
   Two accepted contracts change with this record, and accepting it amends them:
   - Decision 0002 generates the guard "one host per run". If open question 1 takes the CLI path, this one read from
     the issuer host becomes an exception to that guard, and 0002's index row names 0007 as amending it.
   - `host_collector` "never reads or writes the token" today. In the generated mode it writes the token file; the
     owner-entered mode stays as it is.

4. **Rotation is expand, then contract, and the issuer starts it.** The issuer's apply starts a rotation when a
   credential passes a rotation age, a role variable below the maximum age: it adds a second credential to the
   consumer's account while the first still works. The consumer's next apply writes the new one and restarts; its check
   confirms an accepted export. The issuer revokes the old credential only on an apply that sees the service report the
   new credential in use, so an issuer applied before its consumer never revokes a credential still in use; until then
   both stay, and the issuer's check reports the rotation as pending. The issuer's check reports each credential's age
   and fails past the maximum age, so a rotation nobody completes is caught by a check, not by memory. Whether the
   service can report a credential's last use belongs to open question 3.

5. **Rebuild.**
   - *Consumer rebuilt:* its first apply reads its existing credential from the issuer again; nothing is regenerated.
   - *Issuer rebuilt without its state:* it generates a new bootstrap secret and new consumer credentials. Each
     consumer's check fails on rejected exports until its next apply reads the new credential, which is the existing
     check's behaviour for a wrong token. Restoring the issuer's state directory from the host's backup, where the
     service's data is backed up, keeps the old credentials instead.

## Consequences

- The owner types no internal secret; an apply of the issuer and then of each consumer wires them, and the checks show
  when a pair no longer matches.
- A secret moves between hosts only in one place, the consumer's read of its own credential, which a review can
  inspect; the bootstrap secret never moves.
- Generation is opt-in per role, so `host_collector`'s owner-entered token stays the way to reach an external receiver.

## Open questions for review

1. How a host's run reaches the issuer for the one read: a second inventory host the CLI adds for delegated reads
   only, or the consumer fetching its credential over an authenticated endpoint the issuer serves. The first keeps the
   CLI the only path between hosts; the second needs no CLI change but opens a port.
2. Whether the consumer list lives in the issuer's variables (explicit, reviewed) or is derived from the manifest's
   hosts that run the consumer role (no duplication, but couples two hosts' variables).
3. Which service's role is the first issuer, whether its local API can create a least-privilege ingest account, and
   whether it reports when a credential was last used, which revoking safely after a rotation needs.
