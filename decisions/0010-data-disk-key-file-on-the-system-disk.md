# 0010 - Data disk opened by a key file on the system disk

Date: 2027-01-02
Status: accepted

## Context

A host keeps its data on a separate volume. The volume must be unreadable when it leaves the host on its own: a
disk pulled, sold or returned, a cloud volume detached, snapshotted or copied. The host must also come back after a
reboot or a power cut with nobody at a console to type a passphrase, and the data must survive losing the system
disk.

## Decision

1. `data_disk` encrypts the whole volume as LUKS2 with AES-256 in XTS mode (`aes-xts-plain64`, 512-bit key) and
   Argon2id for every keyslot; `check` reads these back from the header.
2. The volume opens at boot from a random 64-byte key file on the system disk, root-owned 0400, through
   `/etc/crypttab` with `nofail`.
3. A second keyslot holds a recovery passphrase only the owner knows and keeps outside the host. The role never
   handles it; `check` fails until it is there. It is what restores a lost key file, so the role never makes a new
   key for an existing header.
4. The role formats only an empty volume (no signature, no partition, zeros in its first MiB) and only when the run
   asks for it; the volume's identity (model for a physical disk, `/dev/disk/by-id/` path for a cloud volume) is
   asserted before it is read.

## Consequences

- Protected: the data volume alone, in anyone's hands.
- Not protected: the running host, anyone who has both the system disk and the data disk, and whoever can read the
  host's memory. A passphrase typed at boot or a network-bound unlock would close the second case and were not chosen:
  both stop an unattended reboot.
- Backups are separate copies and carry their own encryption.
