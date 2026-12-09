#!/usr/bin/env node
// `git-merge-pr` as one guarded command: its guards in its order, then its steps. The owner's accept
// is the skill's to take before this runs; `--skip-factors` is the owner's word too.
//
//   node intelligence/scripts/merge-pr.mjs [<pr>] [--skip-factors] [--dry-run]
//
// Guards, each printed pass or FAIL; the first failure stops the run and the rest print as not
// checked: the branch is not protected (profile `protected_branches`, `default_branch`,
// `integration_branch`); the working tree is clean; HEAD equals its upstream; the pull request is
// this branch's open one and its head is HEAD; the merge policy - `merge_method`,
// `pr_success_factors` and the protected branches - is read from the profile on the fetched
// `origin/<base>`, never from the pull request's own, and the branch is not protected there; CI is
// green on HEAD (`git-finalize-pr` > CI green); no review thread is unresolved; the trial merge
// with the base finds no conflict; the merge state is not BLOCKED, BEHIND, DIRTY, DRAFT or UNKNOWN;
// a state label, when there is one, is `ai:completed`; and each `pr_success_factors` label is
// present and fresh at HEAD (`git-pr-labels` > Reading freshness, `git-verify-pr` > Digests).
// `--skip-factors` waives a missing or stale factor and names it.
//
// Then: `gh pr merge` per that `merge_method` with the subject `<title> (#<n>)`, an empty body and
// `--match-head-commit`, `--delete-branch` only under profile `delete_remote_branch`; it confirms
// the state MERGED, switches to the base, `pull --ff-only`, `fetch --prune` - or, where another
// worktree has the base checked out, `fetch --prune` and detaches at the base's remote head -
// confirms the merge commit is there, deletes the local branch under profile `delete_local_branch`,
// and runs profile `post_merge`. `--dry-run` runs every guard and prints the merge it would make.
//
// Exit codes: 0 merged (or, with --dry-run, would merge); 1 refused or stopped, with the reason.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  Stop, commandWords, done, enabled, isMain, list, loadProfile, main, plain, profileAt, protectedBranches, run, runGuards, runWords,
  short, tool, toolOrNull,
} from './lib.mjs';

const METHODS = ['squash', 'merge', 'rebase'];
const STATES = ['ai:processing', 'ai:completed', 'ai:manual', 'ai:failed'];
const FAILED_RUNS = ['FAILURE', 'STARTUP_FAILURE', 'CANCELLED', 'TIMED_OUT', 'STALE', 'ACTION_REQUIRED'];
const MERGEABLE = ['CLEAN', 'HAS_HOOKS', 'UNSTABLE'];

// The factors this pack's stages write, read from their latest stage report: the stage heading,
// the verdicts that earn the label, and the digest the report's second line names.
export const STAGE_FACTORS = {
  'ai:verified': { stage: 'Verification', skill: 'git-verify-pr', earned: ['PASS'], input: 'steps' },
  'ai:reviewed': { stage: 'Code review', skill: 'git-review-pr', earned: ['CLEAN', 'PASS-WITH-WARNINGS'], input: 'body' },
};

export function parseArgs(argv) {
  const opts = { pr: null, skipFactors: false, dryRun: false };
  for (const arg of argv) {
    if (arg === '--skip-factors') opts.skipFactors = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (/^#?\d+$/.test(arg) && opts.pr === null) opts.pr = Number(arg.replace('#', ''));
    else throw new Stop(`unknown argument: ${arg} (usage: merge-pr.mjs [<pr>] [--skip-factors] [--dry-run])`);
  }
  return opts;
}

// ---- Digests: `git-verify-pr` > Digests ---------------------------------------------------------

// Profile `digest_exclude`: `<start>` .. `<end>` blocks, each marker in backticks, separated by `;`.
export function parseDigestExclude(value) {
  const v = String(value ?? '').trim();
  if (!v || v === 'none') return [];
  return v.split(';').map((part) => {
    const m = /^\s*`([^`]+)`\s*\.\.\s*`([^`]+)`\s*$/.exec(part);
    if (!m) throw new Stop(`profile digest_exclude: \`${part.trim()}\` is not a backticked start marker, \`..\`, and a backticked end marker`);
    return { start: m[1], end: m[2] };
  });
}

// Removes each start marker through the next end marker, both included, every occurrence, left to
// right; a start with no end after it removes nothing.
export function excludeBlocks(text, blocks) {
  let out = text;
  for (const { start, end } of blocks) {
    let kept = '';
    let i = 0;
    for (;;) {
      const s = out.indexOf(start, i);
      if (s < 0) break;
      const e = out.indexOf(end, s + start.length);
      if (e < 0) break;
      kept += out.slice(i, s);
      i = e + end.length;
    }
    out = kept + out.slice(i);
  }
  return out;
}

export const digestOf = (lines) => createHash('sha256').update(lines.join('\n').trim(), 'utf8').digest('hex').slice(0, 12);

// The verification section's lines after its heading (null when the body has no such heading), and
// the body's other lines.
export function splitBody(body, section) {
  const lines = body.split(/\r?\n/);
  const at = lines.indexOf(`## ${section}`);
  if (at < 0) return { steps: null, rest: lines };
  let end = lines.findIndex((l, i) => i > at && l.startsWith('## '));
  if (end < 0) end = lines.length;
  return { steps: lines.slice(at + 1, end), rest: [...lines.slice(0, at), ...lines.slice(end)] };
}

// A glob of a standing check, matched against a whole repository path: `**` crosses directories,
// `*` and `?` do not.
export function globRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length;) {
    if (glob.startsWith('**/', i)) {
      out += '(?:.*/)?';
      i += 3;
    } else if (glob.startsWith('**', i)) {
      out += '.*';
      i += 2;
    } else if (glob[i] === '*') {
      out += '[^/]*';
      i += 1;
    } else if (glob[i] === '?') {
      out += '[^/]';
      i += 1;
    } else {
      out += glob[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  return new RegExp(`^${out}$`);
}

// The backticked globs of an entry's bold lead, `- **`<glob>`, `<glob>`** - ...`; a `**` inside
// backticks belongs to a glob.
function leadGlobs(item) {
  const globs = [];
  for (let i = 4; i < item.length;) {
    if (item[i] === '`') {
      const close = item.indexOf('`', i + 1);
      if (close < 0) break;
      globs.push(item.slice(i + 1, close));
      i = close + 1;
    } else if (item.startsWith('**', i)) break;
    else i += 1;
  }
  return globs;
}

// The entries of a standing-checks file (core `templates/dev-qa-checks.md`): each `- **`<glob>`...**`
// item from its glob line to the line before its *Why* line - or, without one, before the next entry
// or heading - with trailing blank lines dropped, as core's `git-verify-pr` digest script reads them.
export function qaEntries(text) {
  const entries = [];
  let current = null;
  for (const l of text.split(/\r?\n/)) {
    if (/^- \*\*/.test(l)) {
      current = { globs: leadGlobs(l), lines: [l] };
      entries.push(current);
    } else if (current && (/^\s*- \*Why\*/.test(l) || /^#/.test(l))) {
      current = null;
    } else if (current) {
      current.lines.push(l);
    }
  }
  for (const e of entries) while (e.lines.length > 1 && !e.lines.at(-1).trim()) e.lines.pop();
  return entries;
}

// The lines of the standing checks whose globs match a file of the pull request, in file order.
export function matchedQaLines(entries, files) {
  return entries.filter((e) => e.globs.some((g) => files.some((f) => globRegExp(g).test(f)))).flatMap((e) => e.lines);
}

export function digests(body, { section, exclude = [], qaLines = [] }) {
  const { steps, rest } = splitBody(excludeBlocks(body, exclude), section);
  return { steps: steps === null ? 'none' : digestOf([...steps, ...qaLines]), body: digestOf(rest) };
}

// ---- Stage reports and labels: `git-pr-labels` ---------------------------------------------------

// A stage report: `## <Stage> - <VERDICT>`, then `head: <sha> - <key>: <value> - ...`.
export function parseReport(text) {
  const lines = String(text ?? '').replace(/^\s+/, '').split(/\r?\n/);
  const head = /^## (.+?) - ([A-Z][A-Z() -]*?)\s*$/.exec(lines[0] ?? '');
  if (!head || !/^head: /.test(lines[1] ?? '')) return null;
  const fields = {};
  for (const part of lines[1].split(' - ')) {
    const m = /^\s*([a-z]+): (.*)$/.exec(part);
    if (m) fields[m[1]] = m[2].trim();
  }
  return { stage: head[1], verdict: head[2], fields };
}

// The latest report of a stage among comments in the order the forge lists them.
export function latestReport(comments, stage) {
  let found = null;
  for (const c of comments) {
    const report = parseReport(c.body);
    if (report?.stage === stage) found = report;
  }
  return found;
}

const sameCommit = (named, head) => Boolean(named) && named.length >= 7 && head.startsWith(named);

// The checks of one commit as `gh pr view --json statusCheckRollup` lists them, the latest entry per
// name counting: the ones that failed and the ones still running (`git-finalize-pr` > CI green).
export function ciVerdict(rollup) {
  const latest = new Map();
  for (const c of rollup ?? []) {
    const name = c.__typename === 'StatusContext' ? c.context : c.name;
    const time = c.startedAt ?? c.completedAt ?? '';
    const prev = latest.get(name);
    if (!prev || time >= prev.time) latest.set(name, { c, time });
  }
  const failed = [];
  const running = [];
  for (const [name, { c }] of latest) {
    if (c.__typename === 'StatusContext') {
      const state = String(c.state).toUpperCase();
      if (state === 'FAILURE' || state === 'ERROR') failed.push(`${name} (${state.toLowerCase()})`);
      else if (state === 'PENDING' || state === 'EXPECTED') running.push(name);
    } else if (String(c.status).toUpperCase() !== 'COMPLETED') running.push(name);
    else if (FAILED_RUNS.includes(String(c.conclusion).toUpperCase())) failed.push(`${name} (${String(c.conclusion).toLowerCase()})`);
  }
  return { failed, running, count: latest.size };
}

// `git merge-tree --write-tree`: exit 0 is no conflict, exit 1 with a CONFLICT line a conflict,
// anything else a stop (`git-finalize-pr` references, The trial merge).
export function trialMergeVerdict(code, output) {
  if (code === 0) return { ok: true };
  const conflicts = output.split(/\r?\n/).filter((l) => l.startsWith('CONFLICT'));
  if (code === 1 && conflicts.length) return { ok: false, conflict: true, reason: conflicts.slice(0, 3).join('; ') };
  return { ok: false, conflict: false, reason: output.trim().split(/\r?\n/).slice(-2).join(' | ') || `exit ${code}` };
}

export function mergeStateVerdict(state, reviewDecision) {
  const s = String(state ?? '').toUpperCase();
  if (MERGEABLE.includes(s)) return { ok: true, detail: `${s}${reviewDecision ? `, review ${reviewDecision}` : ''}` };
  const why = {
    BLOCKED: 'a branch rule blocks the merge (a required review or check)',
    BEHIND: 'the branch is behind its base and the base requires it up to date',
    DIRTY: 'the forge reports a conflict with the base',
    DRAFT: 'the pull request is a draft',
    UNKNOWN: 'the forge has not computed it yet; run again in a moment',
  }[s] ?? 'an unexpected state';
  return { ok: false, reason: `merge state ${s || 'missing'}: ${why}${reviewDecision ? ` (review ${reviewDecision})` : ''}` };
}

// The state label (`git-workflow` > autonomous PR labels). None means a human-driven pull request.
export function stateVerdict(labels) {
  const states = labels.filter((l) => STATES.includes(l));
  if (!states.length) return { ok: true, detail: 'no state label: human-driven, the state check does not apply' };
  if (states.length > 1) return { ok: false, reason: `several state labels (${states.join(', ')}); exactly one may stand` };
  const [state] = states;
  if (state === 'ai:completed') return { ok: true, detail: 'ai:completed' };
  if (state === 'ai:processing') return { ok: false, reason: 'ai:processing: a run still holds it; its holder finishes it, or the owner clears the claim' };
  return { ok: false, reason: `${state}: the run ended needing the owner's decision; act on it, then the pull request goes back through git-finalize-pr` };
}

// One declared factor: present, and fresh at the head (`git-pr-labels` > Reading freshness).
export function factorVerdict(factor, { labels, comments, head, digests: current, labelEvents, headTime }) {
  const stage = STAGE_FACTORS[factor];
  const owner = stage ? `run ${stage.skill}` : `whoever applies ${factor} applies it again`;
  if (!labels.includes(factor)) return { ok: false, reason: `missing; ${owner}` };
  if (stage) {
    const report = latestReport(comments, stage.stage);
    if (!report) return { ok: false, reason: `stale: no \`## ${stage.stage}\` report on the pull request; ${owner}` };
    const named = report.fields.head;
    if (!sameCommit(named, head)) return { ok: false, reason: `stale: the latest ${stage.stage} report judged ${short(named)}, HEAD is ${short(head)}; ${owner}` };
    const digest = report.fields[stage.input];
    if (digest !== current[stage.input]) {
      return { ok: false, reason: `stale: the latest ${stage.stage} report judged ${stage.input} ${digest ?? 'none named'}, the pull request's ${stage.input} digest is now ${current[stage.input]}; ${owner}` };
    }
    if (!stage.earned.includes(report.verdict)) return { ok: false, reason: `stale: the latest ${stage.stage} report at HEAD is ${report.verdict}; ${owner}` };
    return { ok: true, detail: `${stage.stage} ${report.verdict} at ${short(head)}, ${stage.input} ${digest}` };
  }
  const applied = labelEvents.filter((e) => e.label === factor).map((e) => e.createdAt).sort().at(-1);
  if (!applied) return { ok: false, reason: `its labelling is not among the pull request's last 50 label events, so its freshness cannot be read; ${owner}` };
  if (Number.isNaN(Date.parse(headTime))) return { ok: false, reason: `the head commit's time cannot be read, so its freshness cannot be read; ${owner}` };
  if (Date.parse(applied) < Date.parse(headTime)) return { ok: false, reason: `stale: applied ${applied}, before the head commit of ${headTime}; ${owner}` };
  return { ok: true, detail: `applied ${applied}, after the head commit` };
}

// The `gh pr merge` arguments for profile `merge_method`.
export function mergeArgs({ pr, method, title, head, deleteRemote }) {
  if (!METHODS.includes(method)) throw new Stop(`profile merge_method is \`${method}\`; expected squash, merge or rebase`);
  const args = ['pr', 'merge', String(pr), `--${method}`];
  // A rebase merge writes no merge commit, so there is no subject or body to set.
  if (method !== 'rebase') args.push('--subject', `${title} (#${pr})`, '--body', '');
  args.push('--match-head-commit', head);
  if (deleteRemote) args.push('--delete-branch');
  return args;
}

// The worktree that has `branch` checked out, from `git worktree list --porcelain`, or null.
export function worktreeHolding(porcelain, branch) {
  for (const block of porcelain.split(/\r?\n\s*\r?\n/)) {
    const lines = block.split(/\r?\n/);
    if (lines.includes(`branch refs/heads/${branch}`)) return lines.find((l) => l.startsWith('worktree '))?.slice('worktree '.length) ?? '';
  }
  return null;
}

// The git steps that bring this checkout onto the merged base. Git lets one worktree hold a branch,
// so where another worktree holds the base - the main checkout, while the task ran in a linked
// worktree - that one keeps it, and this one waits detached at the base's remote head, as
// `git-to-base` leaves a linked worktree.
export function baseSync(base, heldElsewhere) {
  return heldElsewhere
    ? [['fetch', '--prune'], ['switch', '--detach', `refs/remotes/origin/${base}`]]
    : [['switch', base], ['pull', '--ff-only'], ['fetch', '--prune']];
}

const quoteArg = (a) => (a === '' || /[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);

const THREADS = 'query($owner: String!, $name: String!, $number: Int!, $endCursor: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100, after: $endCursor) { nodes { isResolved } pageInfo { hasNextPage endCursor } } } } }';
const LABEL_EVENTS = 'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { timelineItems(itemTypes: LABELED_EVENT, last: 50) { nodes { ... on LabeledEvent { createdAt label { name } } } } } } }';

const jsonLines = (text) => text.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));

function guards(ctx) {
  const { git, gitOr, gh, profile } = ctx;
  return [
    {
      name: 'branch is not protected',
      check: (c) => {
        c.branch = gitOr('symbolic-ref', '--short', '-q', 'HEAD');
        if (!c.branch) return { ok: false, reason: 'HEAD is detached; run from the pull request\'s branch' };
        const guarded = protectedBranches(profile);
        if (guarded.has(c.branch)) return { ok: false, reason: `${c.branch} is protected (${[...guarded].join(', ')}); run from the pull request's branch` };
        return { ok: true, detail: c.branch };
      },
    },
    {
      name: 'working tree is clean',
      check: () => {
        const dirty = git('status', '--porcelain');
        return dirty ? { ok: false, reason: `uncommitted work: ${dirty.split('\n').slice(0, 3).join(', ')}` } : { ok: true };
      },
    },
    {
      name: 'HEAD equals its upstream',
      check: (c) => {
        c.head = git('rev-parse', 'HEAD');
        const upstream = gitOr('rev-parse', '--verify', '-q', '@{upstream}');
        if (!upstream) return { ok: false, reason: 'the branch has no upstream; push it through git-commit-push first' };
        if (upstream !== c.head) return { ok: false, reason: `HEAD ${short(c.head)} is not its upstream ${short(upstream)}; unpushed or unpulled work goes through git-commit-push first` };
        return { ok: true, detail: short(c.head) };
      },
    },
    {
      name: "the pull request is this branch's open one, at HEAD",
      check: (c) => {
        if (plain(profile.cli) !== 'gh') return { ok: false, reason: `profile cli is \`${plain(profile.cli)}\`; this script speaks gh` };
        const open = JSON.parse(gh('pr', 'list', '--head', c.branch, '--state', 'open', '--json', 'number,headRefName')).filter((p) => p.headRefName === c.branch);
        if (!open.length) return { ok: false, reason: `no open pull request has the head ${c.branch}` };
        if (c.args.pr !== null && !open.some((p) => p.number === c.args.pr)) {
          return { ok: false, reason: `#${c.args.pr} is not ${c.branch}'s open pull request (that is #${open[0].number}); never merge another branch's` };
        }
        c.pr = c.args.pr ?? open[0].number;
        c.view = JSON.parse(gh('pr', 'view', String(c.pr), '--json',
          'number,title,state,isDraft,headRefName,headRefOid,baseRefName,body,labels,mergeStateStatus,reviewDecision,statusCheckRollup,commits'));
        if (c.view.headRefOid !== c.head) return { ok: false, reason: `the pull request's head is ${short(c.view.headRefOid)}, HEAD is ${short(c.head)}` };
        c.repo = gh('repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner');
        return { ok: true, detail: `#${c.pr} "${c.view.title}" into ${c.view.baseRefName}` };
      },
    },
    {
      // The merge policy is the base's: a change to the profile in the pull request under review
      // takes effect once it is merged, never for its own merge.
      name: "merge policy from the base's profile",
      check: (c) => {
        const base = c.view.baseRefName;
        git('fetch', '--quiet', 'origin', base);
        const at = profileAt(`refs/remotes/origin/${base}`, gitOr);
        const method = plain(at.values.merge_method);
        if (!METHODS.includes(method)) return { ok: false, reason: `merge_method on origin/${base} is \`${method}\`; expected squash, merge or rebase` };
        const guarded = protectedBranches(at.values);
        if (guarded.has(c.branch)) return { ok: false, reason: `${c.branch} is protected on origin/${base} (${[...guarded].join(', ')}); run from the pull request's branch` };
        c.policy = { method, factors: list(at.values.pr_success_factors) };
        const source = at.file ? `origin/${base}` : `origin/${base}, which has no profile, so the schema defaults`;
        return { ok: true, detail: `${source}: merge_method ${method}; factors ${c.policy.factors.join(', ') || 'none'}` };
      },
    },
    {
      name: 'CI is green on HEAD',
      check: (c) => {
        const { failed, running, count } = ciVerdict(c.view.statusCheckRollup);
        if (failed.length) return { ok: false, reason: `failed on ${short(c.head)}: ${failed.join(', ')}; hand off to git-finalize-pr` };
        if (running.length) return { ok: false, reason: `still running on ${short(c.head)}: ${running.join(', ')}; run again once they finish` };
        return { ok: true, detail: count ? `${count} check(s) passed` : 'no check reported' };
      },
    },
    {
      name: 'no unresolved review thread',
      check: (c) => {
        const [owner, name] = c.repo.split('/');
        const resolved = gh('api', 'graphql', '--paginate', '-f', `query=${THREADS}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${c.pr}`,
          '--jq', '.data.repository.pullRequest.reviewThreads.nodes[].isResolved').split(/\r?\n/).filter(Boolean);
        const open = resolved.filter((v) => v.trim() === 'false').length;
        return open ? { ok: false, reason: `${open} unresolved; hand off to git-complete-pr` } : { ok: true, detail: `${resolved.length} thread(s), all resolved` };
      },
    },
    {
      name: 'no conflict with the base',
      check: (c) => {
        // origin/<base> was fetched by the merge policy guard.
        const base = c.view.baseRefName;
        const res = ctx.runner('git', ['merge-tree', '--write-tree', `refs/remotes/origin/${base}`, c.head], { cwd: ctx.root, allowFail: true });
        const verdict = trialMergeVerdict(res.code, `${res.stdout}\n${res.stderr}`);
        if (verdict.ok) return { ok: true, detail: `trial merge with origin/${base}` };
        if (verdict.conflict) return { ok: false, reason: `${verdict.reason}; hand off to ${plain(profile.conflict_skill)}` };
        return { ok: false, reason: `the trial merge stopped: ${verdict.reason}` };
      },
    },
    {
      name: 'merge state allows the merge',
      check: (c) => mergeStateVerdict(c.view.mergeStateStatus, c.view.reviewDecision),
    },
    {
      name: 'state label',
      check: (c) => {
        c.labels = c.view.labels.map((l) => l.name);
        return stateVerdict(c.labels);
      },
    },
    {
      name: 'success factors fresh at HEAD',
      check: (c) => {
        if (!c.policy.factors.length) return { ok: true, detail: `origin/${c.view.baseRefName} declares none` };
        const fresh = [];
        const stale = [];
        for (const factor of c.policy.factors) {
          const verdict = factorVerdict(factor, freshnessInputs(c));
          if (verdict.ok) fresh.push(`${factor} (${verdict.detail})`);
          else stale.push(`${factor}: ${verdict.reason}`);
        }
        if (!stale.length) return { ok: true, detail: fresh.join('; ') };
        if (!c.args.skipFactors) return { ok: false, reason: stale.join('; ') };
        c.waived.push(...stale);
        return { ok: true, waived: `${stale.join('; ')} - waived by --skip-factors` };
      },
    },
  ];
}

// What freshness is read from, fetched once: the comments, the recomputed digests, and - for a
// factor no stage of the pack writes - the label events and the head commit's time.
function freshnessInputs(c) {
  if (c.fresh) return c.fresh;
  const { gh, profile, root } = c;
  const comments = jsonLines(gh('api', '--paginate', `repos/${c.repo}/issues/${c.pr}/comments?per_page=100`, '--jq', '.[] | {body}'));
  const qaFile = plain(profile.qa_checks) === 'auto' ? 'docs/qa-checks.md' : plain(profile.qa_checks);
  let qaLines = [];
  if (qaFile && qaFile !== 'none' && existsSync(join(root, qaFile))) {
    const files = gh('pr', 'view', String(c.pr), '--json', 'files', '--jq', '.files[].path').split(/\r?\n/).filter(Boolean);
    qaLines = matchedQaLines(qaEntries(readFileSync(join(root, qaFile), 'utf8')), files);
  }
  const current = digests(c.view.body ?? '', { section: plain(profile.verify_section), exclude: parseDigestExclude(profile.digest_exclude), qaLines });
  let labelEvents = [];
  if (c.policy.factors.some((f) => !STAGE_FACTORS[f])) {
    const [owner, name] = c.repo.split('/');
    labelEvents = jsonLines(gh('api', 'graphql', '-f', `query=${LABEL_EVENTS}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${c.pr}`,
      '--jq', '.data.repository.pullRequest.timelineItems.nodes[] | select(.label) | {createdAt, label: .label.name}'));
  }
  c.fresh = { labels: c.labels, comments, head: c.head, digests: current, labelEvents, headTime: c.view.commits?.at(-1)?.committedDate };
  return c.fresh;
}

// `deps` is for the tests: the directory it runs in, what starts git and gh (`run`'s shape), what
// runs `post_merge`, and where the lines go.
export function mergePr(argv, { cwd = process.cwd(), runner = run, words = runWords, print = console.log } = {}) {
  const args = parseArgs(argv);
  const root = runner('git', ['rev-parse', '--show-toplevel'], { cwd }).out;
  const gitOr = toolOrNull('git', root, runner);
  const { file, values: profile } = loadProfile(root, gitOr);
  print(`merge-pr: profile ${file ?? 'not found, detected defaults'}; the merge policy is read from the base branch's profile`);

  const ctx = { args, root, profile, runner, waived: [], git: tool('git', root, runner), gitOr, gh: tool('gh', root, runner) };
  const result = runGuards(guards(ctx), ctx, print);
  if (!result.ok) throw new Stop(`${result.name}: ${result.reason}`);

  const base = ctx.view.baseRefName;
  const { method } = ctx.policy;
  const ghArgs = mergeArgs({ pr: ctx.pr, method, title: ctx.view.title, head: ctx.head, deleteRemote: enabled(profile.delete_remote_branch) });
  const postMerge = plain(profile.post_merge);
  // Checked before the merge, so a post_merge the script cannot run never strands a merged pull request.
  const postWords = postMerge && postMerge !== 'none' ? commandWords(postMerge) : null;
  const held = worktreeHolding(ctx.git('worktree', 'list', '--porcelain'), base) !== null;
  const sync = baseSync(base, held);
  const onBase = held ? `HEAD detached at origin/${base} (${base} is checked out in another worktree, which keeps it)` : base;
  if (args.dryRun) {
    print(`dry run: would run gh ${ghArgs.map(quoteArg).join(' ')}, then ${sync.map((s) => `git ${s.join(' ')}`).join(', ')}`
      + `${enabled(profile.delete_local_branch) ? `, delete ${ctx.branch}` : ''}${postWords ? `, run \`${postMerge}\`` : ''}; nothing merged`);
    return 0;
  }

  const { git, gh } = ctx;
  const merging = runner('gh', ghArgs, { cwd: root, allowFail: true });
  const merged = JSON.parse(gh('pr', 'view', String(ctx.pr), '--json', 'state,mergedAt,mergeCommit'));
  if (merged.state !== 'MERGED') {
    const said = (merging.stderr.trim() || merging.stdout.trim()).split(/\r?\n/).slice(-3).join(' | ');
    throw new Stop(`#${ctx.pr} is ${merged.state}, not MERGED, after gh pr merge${said ? ` (${said})` : ''}; nothing else was done`);
  }
  const sha = merged.mergeCommit?.oid;
  if (!sha) throw new Stop(`#${ctx.pr} is MERGED, but the forge names no merge commit; the base and the local branch are left as they are`);
  done(`merged #${ctx.pr} as ${short(sha)} (${method})`, print);

  const after = (what, fn) => {
    try {
      return fn();
    } catch (err) {
      throw new Stop(`#${ctx.pr} is merged as ${short(sha)}, but ${what} failed: ${err.message}`);
    }
  };
  for (const step of sync) after(`git ${step.join(' ')}`, () => git(...step));
  if (runner('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], { cwd: root, allowFail: true }).code !== 0) {
    throw new Stop(`#${ctx.pr} is merged as ${short(sha)}, but ${onBase} does not contain it after the sync; the local branch is kept`);
  }
  done(`${onBase} at ${short(git('rev-parse', 'HEAD'))} contains ${short(sha)}`, print);
  if (enabled(profile.delete_local_branch) && gitOr('rev-parse', '--verify', '-q', `refs/heads/${ctx.branch}`)) {
    // A squash or rebase merge rewrites the commits, so only the confirmed MERGED state makes -D safe.
    after(`deleting ${ctx.branch}`, () => git('branch', method === 'merge' ? '-d' : '-D', ctx.branch));
    done(`deleted the local branch ${ctx.branch}`, print);
  }
  if (postWords) {
    if (words(postWords, { cwd: root }) !== 0) throw new Stop(`#${ctx.pr} is merged as ${short(sha)}, but post_merge \`${postMerge}\` failed`);
    done(`ran post_merge \`${postMerge}\``, print);
  }
  const dirty = git('status', '--porcelain');
  if (dirty) throw new Stop(`#${ctx.pr} is merged as ${short(sha)}, but the checkout is not clean afterwards: ${dirty.split('\n').slice(0, 3).join(', ')}`);
  done(`the checkout is clean${ctx.waived.length ? `; waived by --skip-factors: ${ctx.waived.join('; ')}` : ''}`, print);
  return 0;
}

if (isMain(import.meta.url)) main('merge-pr', mergePr);
