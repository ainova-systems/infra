---
description: "Guarded scripts for a git skill's commit and push, merge, and release"
---

# Git actions

When a git skill's step commits and pushes, merges a pull request, or tags and publishes a release, run the matching script in `intelligence/scripts/` instead of the raw command. Each script carries the guards of the skill step it replaces and reads branch policy from the project profile - the merge policy from the base branch's, which the pull request cannot change for its own merge - so `.claude/settings.json` allows these three scripts by name without a prompt.

| Skill step | Script |
|---|---|
| `git-commit-push`: the commit and the push | `node intelligence/scripts/commit-push.mjs --message "<one line>" <path>...` (`--message-file <file>` for a message with a backtick or a quote) |
| `git-merge-pr`: its guards and steps | `node intelligence/scripts/merge-pr.mjs <pr> [--skip-factors] [--dry-run]` |
| `git-create-release`: the tag and the release object | `node intelligence/scripts/release.mjs <the arguments the skill names>` |

- The script replaces one step, not the skill. Its other steps still run around it: regenerate, the gates, the diff review and the secret scan before a commit; the owner's accept before a merge, with `--skip-factors` only on the owner's word, which its permission prompt asks for; the pending-step review, the owner gate and the dry run before a release.
- Run a script as its own command from the repository root: the allow rule covers that command alone, and a `cd` or any other command chained to it needs its own permission.
- A refusal names the failed guard and the skill that clears it: act on that. `gh pr merge`, `gh release create` and a release-tag push stay behind the permission prompt, so reaching for them around a refusal reaches the owner.
