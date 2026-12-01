---
description: Project-specific configuration consumed by the intelligence-dev-packs rules and skills
---

# Project Profile

Filled from the repository for the intelligence-dev-packs (core) rules and skills. Skills
resolve each value in order: this profile, then auto-detection, then asking once. Keep entries
as plain `key: value` lines.

## Branching

- default_branch: main
- integration_branch: none
- branch_prefixes: feature/, bugfix/, hotfix/
- update_strategy: merge
- conflict_skill: git-resolve-conflicts
- protected_branches: main             <!-- .github/rulesets/protect-main.json: no deletion, no force-push -->
- direct_lane: none

## Commits

- commit_style: pack-default           <!-- matches CONTRIBUTING.md: one line, capital first letter, past tense, no generated trailers -->
- reference_ids: none
- artifact_language: english
- regenerate: intelligence sync        <!-- AGENTS.md is committed generated output -->

## Verification

- verify: bash scripts/verify.sh       <!-- every part, cheapest first; `bash scripts/verify.sh cli packs` runs only the named parts. CI runs the same commands (.github/workflows/ci.yml). Adding a gate means editing scripts/verify.sh -->
- typecheck: npm --prefix cli run typecheck
- lint: bash scripts/verify.sh packs collection   <!-- pack structure; collection syntax and ansible-lint, which need collection/requirements*.txt or the control container -->
- test: npm --prefix cli test
- coverage_gate: none
- verify_section: Manual Verification
- qa_env: local                        <!-- a CLI and Ansible content with no preview environment: verification steps run the built CLI on this machine -->
- app_run: npm --prefix cli run build  <!-- then `node cli/dist/bin.js <command>`; `INFRA_SOURCE_DIR=<this checkout>` runs a project against this checkout -->
- app_url: none
- code_review_skill: auto
- qa_checks: auto
- digest_exclude: none

## Workspace

- handoff_dir: auto                    <!-- .tmp/ is gitignored -->
- secrets_file: .env                   <!-- gitignored; the operator env file holds connection values only (decisions/0003) -->

## Delivery flow

- flow_intake: auto
- flow_implement: auto
- flow_approvals: per-gate
- worktree_policy: auto
- worktree_root: auto
- worktree_create: none
- worktree_remove: none
- flow_queue: none
- to_base_command: none

## Pull requests

- cli: gh
- pr_target: auto
- merge_method: squash                 <!-- merged PRs land as one commit with the PR title -->
- pr_template: auto
- pr_risk_size: off
- pr_success_factors: ai:verified, ai:reviewed
- max_pr_rounds: 3
- draft_ready: finalize
- delete_local_branch: true
- delete_remote_branch: false          <!-- the repository deletes head branches on merge -->
- post_merge: intelligence sync        <!-- re-renders the gitignored agent context (.claude/) from the merged base -->

## Releases

- release_flow: tag-on-default
- release_cut: release-pr              <!-- owner's choice: main is protected, so the release change-set lands through a release/X.Y.Z pull request -->
- release_review: pr-section: Deployment notes
- manual_apply_globs: .github/rulesets/**   <!-- applied by hand with `gh api -X POST repos/<owner>/<repo>/rulesets --input <file>` (CONTRIBUTING.md) -->
- drift_check: none
- changelog: continuous                <!-- every change adds its line under ## [Unreleased] in CHANGELOG.md -->
- version_source: cli/package.json
- release_docs: cli/package-lock.json, collection/galaxy.yml   <!-- carry the same version; release.yml refuses a tag whose X.Y.Z differs from cli/package.json or collection/galaxy.yml -->
- release_artifact: github-release     <!-- publishing the GitHub release publishes the CLI to npm (decisions/0005) -->
- release_notes: changelog-section     <!-- the install line `npm install -g @ainova-systems/infra` above the version's changelog section -->
- tagger: maintainer                   <!-- annotated tag, then `gh release create vX.Y.Z --verify-tag` -->
- tag_format: vX.Y.Z                   <!-- a -rc.N suffix publishes to npm `next` -->

## Documentation

- decisions_dir: decisions
- adr_naming: numbered                 <!-- NNNN-<slug>.md, indexed in decisions/README.md -->
- decision_lifecycle: log
- defect_log: auto

## Tracker

- tracker: auto
- tracker_cli: auto
- tracker_item_ref: auto
- tracker_writes: none
