# 0008 - Dependency collections pinned by commit, without Galaxy

Date: 2026-12-29
Status: accepted

## Context

The roles call five collections from other publishers, and those call four more. `collection/requirements.yml`
pinned the five by version number and let `ansible-galaxy` resolve the rest from the Galaxy catalog. A version
number names an archive, not its content: an archive replaced under the same number installs without a warning. The
Galaxy catalog was compromised on 2026-12-07 and has been offline since 2026-12-26, so a pin by number is no longer
trustworthy, and a new install or a CI run of the collection cannot complete at all while it is down.

## Decision

1. `collection/requirements.yml` lists every collection the roles need, dependencies included, each as its source
   repository on GitHub (`name: https://github.com/<owner>/<repository>.git`, `type: git`) at the full commit its
   release tag points to (`version: <40 characters>`). A comment directly above each entry names the collection and
   its version, `# <namespace.name> <version>`; tools outside this repository read that format.
2. Every install passes `--no-deps`: the runner, `collection/scripts/validate.sh`, the control container and the
   instructions for a project without the CLI. A dependency missing from the list fails the run instead of arriving
   from the catalog.
3. The runner adds `--no-deps` only when every entry of the locked source's file is `type: git`, so a project whose
   `infra.lock` pins an earlier release installs as it did, through Galaxy, until it updates.
4. A collection moves to a new version by a reviewed change of its commit and comment, taken from the release tag of
   its repository. Dependabot does not read Ansible requirements; its weekly updates cover npm, pip, Docker and
   GitHub Actions.

## Consequences

- A commit names its content, so a replaced archive cannot reach a run, and an install no longer depends on Galaxy.
- A collection built from its repository carries the `galaxy.yml` of that commit. Where a publisher sets the version
  only when it builds the archive, the installed collection reports an older version: devsec.hardening 11.0.0 reports
  10.6.0. Its content is the release's; the comment, not the installed metadata, names the version.
- Updating a collection means reading its repository's tags, and its dependencies' tags, by hand or with a tool
  outside this repository.
