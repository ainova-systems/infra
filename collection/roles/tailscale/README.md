# tailscale

The Tailscale client from the vendor's signed apt repository at a pinned version, its daemon, and inbound ports
opened on the tailnet interface only, so a host is reached from anywhere through the tailnet while every other
network the host sits on can be treated as public.

Supported: Ubuntu 26.04 (default for new hosts) or 24.04, x86_64, systemd (asserted). Requires `become: true`.
Apply after `host_base`, which enables `ufw`; this role only adds allows.

## Entry points

| Tasks | Effect |
|---|---|
| `main` | Verifies the repository signing key against its pinned fingerprint before trusting it, writes the package source, installs the client at `tailscale_version` and holds it, runs `tailscaled`, and allows SSH and `tailscale_firewall_allow` inbound on the tailnet interface only. Never joins the tailnet |
| `check` | Read-only. Client installed at the pin and held, keyring and source equal to the role's, daemon enabled and active, no advertised route or exit node, each allow present on the interface; one assert lists every failed control. A host not joined yet is reported, not failed |

## Joining

The owner joins each host once, on the host:

```text
sudo tailscale up
```

It prints a login link; the node then appears in the tailnet's admin console, where its access rules (ACLs) and key
expiry are managed. Pass no `--advertise-routes` and no `--advertise-exit-node`: the check fails while the host
advertises either, because the host's other networks would then reach the tailnet through it.

## Closing the other networks

The allows here are bound to the interface, so a packet from any other network never matches them, whatever its
source address. Once the host has joined, a port reached through the tailnet can leave `host_base_firewall_allow`
and be removed with `host_base_firewall_remove`. SSH from a local network (`host_base_ssh_allow_from`) may stay as
the way in when the tailnet is down: `host_base` keeps it key-only.

## Variables

| Variable | Default | Purpose |
|---|---|---|
| `tailscale_version` | `1.104.7` | Exact client version, held at it; a pin change and a re-apply move it |
| `tailscale_apt_repo_url` | `https://pkgs.tailscale.com/stable/ubuntu` | The vendor's stable repository |
| `tailscale_apt_key_fingerprint` | `2596A99EAAB33821893C0A79458CA832957F5868` | The only repository key the role trusts |
| `tailscale_interface` | `tailscale0` | Interface the allows are bound to |
| `tailscale_firewall_allow` | `[]` | Further inbound ports from the tailnet, each `{port, proto}`; SSH (`host_base_ssh_port`, default 22) is always allowed |

## Controls

| Control | How |
|---|---|
| Authentic packages | The key is downloaded to a candidate and trusted only at its pinned fingerprint; the source is signed by that keyring alone |
| No auth key in the repository | Joining is the owner's interactive step; the role never handles a key |
| Plain member | The check fails while the host advertises a route or an exit node |
| Tailnet-only ports | Allows are bound to `tailscale_interface`, never to a source range |
