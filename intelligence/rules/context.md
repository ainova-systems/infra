---
description: "What this repository releases, its parts and their conventions, and what may never enter it"
---

# infra

One tag `vX.Y.Z` releases every part of this repository together (`decisions/0001-one-repository-one-version.md`):

| Path | Part | Conventions |
|---|---|---|
| `cli/` | `@ainova-systems/infra`, the `infra` command (TypeScript, Node.js 24) | `CONTRIBUTING.md` › The CLI |
| `collection/` | `ainova.infra`, the Ansible roles | `CONTRIBUTING.md` › The collection |
| `packs/` | `@ainova-systems/infra-*` Intelligence packs, declared in the root `index.yaml` | `CONTRIBUTING.md` › The packs; `docs/packs-design.md` |
| `container/` | The control container: the same pinned toolchain as an image | `container/README.md` |

Read the part's conventions before changing it.

- Generic only. A change belongs here when a second project would need the same behaviour with only values changed; the values become role variables, manifest keys or profile keys. No project, customer, host, address, provider or person name in code, packs, examples or tests, and never a secret, token, key or Ansible Vault payload.
- `packs/` is product: the packs other projects install. This project's own agent context is `intelligence/`, and `.intelligence/packages/` is an installed copy of other repositories' packages. Project artifacts do not use the `infra-` prefix; it belongs to the packs.
- Contracts move together. A CLI manifest key, command or guard changes `cli/README.md` and the tests in the same change; a pack skill that names a CLI command changes with that command.
