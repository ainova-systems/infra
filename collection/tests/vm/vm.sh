#!/usr/bin/env bash
# Throwaway Ubuntu 26.04 VMs for testing roles on a clean host (QEMU with KVM, user-mode network, no root).
# Every disk, image, key and seed lives under $VM_DIR; nothing is installed as a service or started at boot.
#
#   VM_DIR=<dir> vm.sh fetch                          download the cloud image and check it against SHA256SUMS
#   VM_DIR=<dir> vm.sh create <name> <port> [DISK...] create and boot a VM, with an empty data disk per DISK:
#                                                     <GB> a cloud-like volume, <GB>:<model> a physical-like disk
#   VM_DIR=<dir> vm.sh ssh <name> [command...]        run a command as the account ops (passwordless sudo)
#   VM_DIR=<dir> vm.sh wait <name>                    wait until SSH answers (after a reboot)
#   VM_DIR=<dir> vm.sh stop <name> | start <name>     power off / boot again; the disks stay
#   VM_DIR=<dir> vm.sh inventory <name>               print Ansible connection variables for the VM
#   VM_DIR=<dir> vm.sh destroy <name>                 power off and delete every file of the VM
#
# Host ports on 127.0.0.1: <port> -> 22, <port>+1 -> 6443, +2 -> 10250, +3 -> 30080, +4 -> 80. Traffic through them
# reaches the VM on its external interface, as traffic from another machine would. A <GB> disk appears in the VM as
# /dev/disk/by-id/virtio-testdata<N>; a <GB>:<model> disk is an IDE disk with that model string and the SMART data
# QEMU emulates, as /dev/disk/by-id/ata-<model>_testdata<N> (spaces become _). VM_MEMORY (MiB, default 3584) and
# VM_CPUS (default 2) size each VM.
set -euo pipefail

: "${VM_DIR:?set VM_DIR to the directory that holds the VMs}"
RELEASE=https://cloud-images.ubuntu.com/releases/26.04/release
IMAGE=ubuntu-26.04-server-cloudimg-amd64.img
BASE=$VM_DIR/$IMAGE
KEY=$VM_DIR/id_ed25519
cmd="${1:?command}"
shift
name="${1:-}"
[ $# -eq 0 ] || shift
vm="$VM_DIR/$name"
# A name is one path component: destroy removes $VM_DIR/<name>, never $VM_DIR itself or anything beside it.
if [ "$cmd" != fetch ] && [[ ! "$name" =~ ^[a-z][a-z0-9-]{0,30}$ ]]; then
  echo "name the VM with [a-z][a-z0-9-]* (got '$name')" >&2
  exit 2
fi

sshvm() {
  ssh -i "$KEY" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=5 \
    -p "$(cut -d' ' -f1 "$vm/ports")" ops@127.0.0.1 "$@"
}
wait_ssh() {
  for _ in $(seq 60); do
    if sshvm true 2>/dev/null; then
      echo "up: $name"
      return 0
    fi
    sleep 5
  done
  echo "timeout waiting for SSH on $name" >&2
  return 1
}
boot() {
  local p22 p6443 p10250 p30080 p80 extra=()
  read -r p22 p6443 p10250 p30080 p80 <"$vm/ports"
  mapfile -t extra <"$vm/extra"
  qemu-system-x86_64 -enable-kvm -cpu host -smp "${VM_CPUS:-2}" -m "${VM_MEMORY:-3584}" -name "$name" \
    -drive "file=$vm/root.qcow2,if=none,id=root,format=qcow2" -device virtio-blk-pci,drive=root,bootindex=0 \
    -drive "file=$vm/seed.img,if=virtio,format=raw" \
    ${extra[0]:+"${extra[@]}"} \
    -nic "user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:$p22-:22,hostfwd=tcp:127.0.0.1:$p6443-:6443,hostfwd=tcp:127.0.0.1:$p10250-:10250,hostfwd=tcp:127.0.0.1:$p30080-:30080,hostfwd=tcp:127.0.0.1:$p80-:80" \
    -display none -serial "file:$vm/console.log" -pidfile "$vm/pid" -daemonize
  wait_ssh
}
halt() {
  if [ -f "$vm/pid" ] && kill "$(cat "$vm/pid")" 2>/dev/null; then sleep 2; fi
  rm -f "$vm/pid"
}

case "$cmd" in
  fetch)
    mkdir -p "$VM_DIR"
    curl -sSfL -o "$VM_DIR/SHA256SUMS" "$RELEASE/SHA256SUMS"
    curl -sSfL -o "$BASE.part" "$RELEASE/$IMAGE"
    mv "$BASE.part" "$BASE"
    (cd "$VM_DIR" && grep " \*\?$IMAGE\$" SHA256SUMS | sed 's/ \*/  /' | sha256sum -c -)
    ;;
  create)
    port="${1:?port}"
    shift
    [ -f "$BASE" ] || { echo "no $BASE: run vm.sh fetch first" >&2; exit 1; }
    [ ! -e "$vm" ] || { echo "$vm exists: destroy it first" >&2; exit 1; }
    [ -f "$KEY" ] || ssh-keygen -q -t ed25519 -N '' -f "$KEY"
    mkdir -p "$vm"
    qemu-img create -q -f qcow2 -b "$BASE" -F qcow2 "$vm/root.qcow2" 20G
    : >"$vm/extra"
    i=0
    for disk in "$@"; do
      i=$((i + 1))
      gb="${disk%%:*}"
      [[ "$gb" =~ ^[0-9]+$ ]] || { echo "a disk is <GB> or <GB>:<model> (got '$disk')" >&2; exit 2; }
      qemu-img create -q -f qcow2 "$vm/data$i.qcow2" "${gb}G"
      printf '%s\n' -drive "file=$vm/data$i.qcow2,if=none,id=data$i,format=qcow2" >>"$vm/extra"
      if [ "$disk" = "$gb" ]; then
        printf '%s\n' -device "virtio-blk-pci,drive=data$i,serial=testdata$i" >>"$vm/extra"
      else
        model="${disk#*:}"
        [[ "$model" =~ ^[A-Za-z0-9\ ._-]{1,40}$ ]] || { echo "a model is letters, digits, spaces, . _ - (got '$model')" >&2; exit 2; }
        printf '%s\n' -device "ide-hd,drive=data$i,model=$model,serial=testdata$i" >>"$vm/extra"
      fi
    done
    # The account is ops: the cloud image already has a group named admin.
    cat >"$vm/user-data" <<EOF
#cloud-config
hostname: $name
users:
  - name: ops
    sudo: "ALL=(ALL) NOPASSWD:ALL"
    shell: /bin/bash
    ssh_authorized_keys: ["$(cut -d' ' -f1,2 "$KEY.pub")"]
EOF
    cloud-localds "$vm/seed.img" "$vm/user-data"
    echo "$port $((port + 1)) $((port + 2)) $((port + 3)) $((port + 4))" >"$vm/ports"
    boot
    ;;
  start) boot ;;
  ssh) sshvm "$@" ;;
  wait) wait_ssh ;;
  stop) halt ;;
  inventory)
    cat <<EOF
ansible_host: 127.0.0.1
ansible_port: $(cut -d' ' -f1 "$vm/ports")
ansible_user: ops
ansible_ssh_private_key_file: $KEY
ansible_ssh_common_args: -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null
ansible_python_interpreter: /usr/bin/python3
EOF
    ;;
  destroy)
    halt
    rm -rf "$vm"
    echo "destroyed: $name"
    ;;
  *)
    echo "unknown command $cmd (fetch, create, start, ssh, wait, stop, inventory, destroy)" >&2
    exit 2
    ;;
esac
