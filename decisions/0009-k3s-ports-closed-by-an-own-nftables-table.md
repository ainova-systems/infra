# 0009 - k3s ports closed by the role's own nftables table

Date: 2027-01-02
Status: accepted

## Context

A single-node k3s server opens the Kubernetes API and the supervisor (6443), the kubelet (10250), health and metrics
ports, and every NodePort on all addresses. The hosts of this collection filter inbound traffic with `ufw`
(`host_base`), but k3s, kube-proxy and flannel write their own packet rules, and a NodePort is rewritten by
destination NAT in `prerouting`, before any filter `ufw` writes sees the packet. On a test node with `ufw` active
and denying inbound by default, a NodePort answered from outside. Binding each component to loopback is not a way
out either: pods reach the API through the node's address, so the API cannot listen on loopback alone.

## Decision

1. `k3s_node` loads its own nftables table, `inet k3s_node_guard`, from a file it writes, through a oneshot unit
   ordered before the network and required by `k3s.service`: k3s does not start without it and stops when it goes.
2. Its one chain hooks `prerouting` at priority -150, after connection tracking and before destination NAT. It
   accepts everything from loopback, the pod network interfaces and declared trusted interfaces, and drops new
   connections from any other interface to the ports of k3s and the NodePort range.
3. The components keep their default bind addresses. Reaching the API from outside goes through an SSH tunnel to
   loopback, or through a declared trusted interface.
4. The proof is observed on a running node from another machine, never read from `ufw` or a configuration file.

## Consequences

- The protection does not depend on `ufw`, on the order of rules in the tables k3s and kube-proxy own, or on their
  rewrites after a restart: those tools do not touch a table they did not create.
- Ports a workload opens on purpose (a `hostPort`, a LoadBalancer of `servicelb`) are not guarded; closing those is
  the workload's or `ufw`'s business.
- Anything that flushes the whole ruleset (`nft flush ruleset`, the stock `nftables.service` configuration) removes
  the table; `check` fails while it is not loaded, and a restart of the guard unit brings it back.
