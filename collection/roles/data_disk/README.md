# data_disk

One whole data volume as LUKS2, encrypted with AES-256 in XTS mode and keyed through Argon2id. It is opened at boot
by a root-only key file on the system disk and mounted as XFS with project quotas and `nofail`. Units that write
there wait for the mount. `smartd` watches a physical disk on request. The owner's recovery passphrase sits in a
second keyslot the role never sees.

Opt-in: a host that does not list the role is unchanged. One volume per host: `/etc/projects`, `/etc/projid` and
`/etc/smartd.conf` belong to the host, and the role writes them whole.

## What the encryption protects, and what it does not

| Case | Protected |
|---|---|
| The data disk alone leaves the host: pulled, sold, returned under warranty, or a cloud volume detached, snapshotted or copied on its own | Yes: without the key file or the recovery passphrase its content is unreadable |
| A disk that fails and cannot be wiped | Yes, for the same reason |
| The running server: anyone or anything with root, or with the rights of a service reading the mounted volume | No: the volume is open while the host runs |
| Someone who has both the system disk (the key file) and the data disk: the whole machine, or copies of both volumes | No: the key file opens the volume |
| Memory of a running host, a hypervisor or provider that can read the host's memory or both volumes | No |
| Backups | No: they are separate copies and need their own encryption |

The key file on the system disk trades protection of the whole machine for a boot without a person typing a
passphrase ([decision 0010](../../../decisions/0010-data-disk-key-file-on-the-system-disk.md)).

## Requirements

| Requirement | Source |
|---|---|
| Ubuntu 26.04, systemd | asserted |
| The volume attached, identified by model (physical) or by a `/dev/disk/by-id/` path (cloud) | asserted before anything reads or writes it |
| `cryptsetup`, `xfsprogs`, and `smartmontools` with `data_disk_smartd` | installed by the role |
| `become: true`, gathered facts | the calling play |

## Entry points

| Tasks | Effect |
|---|---|
| `main` | Asserts inputs and the volume's identity. An empty volume is formatted only with `-e data_disk_initialize=true`; a header is opened with its key file. Then crypttab, the mount, quotas, drop-ins, `smartd`. Idempotent. |
| `check` | Read-only. One assert lists every failed control ([Check](#check)). |

## Variables

| Variable | Default | Meaning |
|---|---|---|
| `data_disk_device` | `""` | The volume: a `/dev/disk/by-id/` path for a cloud volume; any path to a physical disk, whose model is then asserted. Required |
| `data_disk_model` | `""` | Start of the model string (`/sys/class/block/<dev>/device/model`) of a physical disk; empty for a cloud volume |
| `data_disk_initialize` | `false` | Format an empty volume. Pass it on the first run only: `-e data_disk_initialize=true` |
| `data_disk_name` | `data` | Name of the opened volume, `/dev/mapper/<name>`, and of its key file |
| `data_disk_keyfile_dir` | `/etc/luks-keys` | Root-only 0700 directory of the key file `<name>.key` (root, 0400) |
| `data_disk_mount` | `/srv/data` | Mount point |
| `data_disk_mount_options` | `[noatime, nodev, nosuid]` | Mount options; `prjquota`, `nofail` and `x-systemd.device-timeout=60s` are always added. Leave out `noexec` when containers run from the volume |
| `data_disk_services` | `[]` | Units that write under the mount (`k3s.service`, for example): each gets a drop-in `RequiresMountsFor=<mount>` |
| `data_disk_projects` | `[]` | Directories with an XFS project quota: `{name, id, path, owner, limit}`, `limit` binary (`500M`, `20G`, `4T`) |
| `data_disk_smartd` | `false` | `smartd` for the disk; only with `data_disk_model` (a physical disk) on a physical host, since Ubuntu's `smartmontools.service` does not start in a virtual machine |
| `data_disk_smartd_schedule` / `_temperature` | `(S/../.././02\|L/../01/./03)` / `4,45,55` | Self-tests (short daily, long monthly) and temperature warnings |

```yaml
# A cloud volume
data_disk_device: /dev/disk/by-id/virtio-vol-data
data_disk_mount: /srv/data
data_disk_services: [k3s.service]
# A physical disk
data_disk_device: /dev/disk/by-id/ata-EXAMPLE_SSD_4TB_S0000000
data_disk_model: EXAMPLE SSD 4TB
data_disk_smartd: true
```

## Behaviour

| Step | Rule |
|---|---|
| Identity | The path must resolve; a physical disk's model must start with `data_disk_model`, a cloud volume's path must be under `/dev/disk/by-id/`. Otherwise the run stops before reading the volume |
| Content | A LUKS header is opened. An empty volume (no signature, no partition, zeros in its first MiB) is formatted only with `data_disk_initialize`. Anything else (a file system, a partition table, unknown data) stops the run with nothing written |
| Format | A new 64-byte key file from `/dev/urandom`, born root-only 0400 and never overwritten; `cryptsetup luksFormat --type luks2 --cipher aes-xts-plain64 --key-size 512 --pbkdf argon2id`; XFS labelled `<name>` inside, in the same run only: a header made earlier whose volume holds no XFS stops the run. A LUKS1 or unreadable header stops it too |
| Key file | A header whose key file is missing stops the run: no new key is made ([Lost key file](#lost-key-file)). A key file that does not open the header stops it too |
| Boot | `/etc/crypttab`: `<name> UUID=<uuid> <key file> luks,nofail`; `/etc/fstab`: the mapper on the mount with the options. The host boots without the volume; units listed in `data_disk_services` do not start until it is mounted |
| Quotas | `/etc/projects` and `/etc/projid` from the list; each directory private to its owner (0700), in its project, with its hard limit. A limit changes online |
| Check mode | Supported: on an empty volume the format is reported, nothing is written |
| smartd | Only for a physical disk on a physical host; refused in a virtual machine, where Ubuntu's unit does not start |

## Recovery passphrase

The second keyslot holds a passphrase only the owner knows, kept outside the host. `check` fails until it is there.
On the host, as root, once after the first apply:

```sh
cryptsetup luksAddKey --pbkdf argon2id --key-file /etc/luks-keys/data.key <device>
```

`cryptsetup` asks for the new passphrase twice; the role never sees it.

## Lost key file

A rebuilt system disk, or a lost key file, leaves the header without its key. The role stops rather than make a new
one. Restore it with the recovery passphrase:

```sh
install -d -m 0700 /etc/luks-keys
(umask 0277; head -c 64 /dev/urandom > /etc/luks-keys/data.key)
cryptsetup luksAddKey --pbkdf argon2id --new-keyfile /etc/luks-keys/data.key <device>   # asks for the passphrase
cryptsetup luksKillSlot <device> <slot of the lost key file>                           # asks for the passphrase; luksDump lists the slots
```

Then apply again.

## Check

`tasks_from: check` asserts:
- the volume: its identity, and a LUKS header whose segments use `aes-xts-plain64` and whose keyslots all hold a
  512-bit key through Argon2id, with at least two keyslots;
- the key file: root-only 0400, and it opens the header;
- `/etc/crypttab`: the declared line;
- the mount: XFS from the mapper with `prjquota`, and the fstab entry with the declared options;
- each project: directory owner, mode, project ID and limit;
- each declared unit: its drop-in;
- with `data_disk_smartd`: `smartd` active, the disk's SMART health `PASSED`, and no reallocated, pending or
  offline-uncorrectable sectors.

It reports the volume, its model and the number of keyslots. Every probe uses platform tools (`readlink`, `blkid`,
`lsblk`, `cmp`, `cryptsetup`, `findmnt`, `xfs_io`, `xfs_quota`, `smartctl`, `systemctl`, `cat`).
