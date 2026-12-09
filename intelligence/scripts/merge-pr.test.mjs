import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  baseSync, ciVerdict, digestOf, digests, excludeBlocks, factorVerdict, globRegExp, latestReport, matchedQaLines, mergeArgs, mergePr, mergeStateVerdict,
  parseArgs, parseDigestExclude, parseReport, qaEntries, splitBody, stateVerdict, trialMergeVerdict, worktreeHolding,
} from './merge-pr.mjs';
import { Stop } from './lib.mjs';
import { sandbox } from './test-support.mjs';

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);

const BODY = [
  '## Why',
  '- **Who and where:** a maintainer',
  '',
  '## Manual Verification',
  '1. Run the probe. Expected: it passes.',
  '2. Run the gate. Expected: green.',
  '',
  '## Automated Gates',
  '- `node --test`',
].join('\n');

test('parseArgs takes an optional pull request number and the two flags', () => {
  assert.deepEqual(parseArgs([]), { pr: null, skipFactors: false, dryRun: false });
  assert.deepEqual(parseArgs(['12', '--dry-run', '--skip-factors']), { pr: 12, skipFactors: true, dryRun: true });
  assert.deepEqual(parseArgs(['#7']), { pr: 7, skipFactors: false, dryRun: false });
  assert.throws(() => parseArgs(['12', '13']), Stop);
  assert.throws(() => parseArgs(['--admin']), /unknown argument/);
});

test('the steps digest covers the verification section and the body digest the rest', () => {
  const { steps, rest } = splitBody(BODY, 'Manual Verification');
  assert.deepEqual(steps, ['1. Run the probe. Expected: it passes.', '2. Run the gate. Expected: green.', '']);
  assert.equal(rest.includes('## Manual Verification'), false);
  const d = digests(BODY, { section: 'Manual Verification' });
  assert.equal(d.steps, sha256('1. Run the probe. Expected: it passes.\n2. Run the gate. Expected: green.'));
  assert.equal(d.body, sha256('## Why\n- **Who and where:** a maintainer\n\n## Automated Gates\n- `node --test`'));
  assert.equal(digestOf(['  x  ', '']), sha256('x'));
});

test('a CRLF body digests like its LF form, and editing the steps leaves the body digest alone', () => {
  const lf = digests(BODY, { section: 'Manual Verification' });
  assert.deepEqual(digests(BODY.replace(/\n/g, '\r\n'), { section: 'Manual Verification' }), lf);
  const edited = digests(BODY.replace('it passes', 'it passes twice'), { section: 'Manual Verification' });
  assert.equal(edited.body, lf.body);
  assert.notEqual(edited.steps, lf.steps);
});

test('without the verification heading the steps digest is none and the body digest covers everything', () => {
  const d = digests(BODY, { section: 'Verification Steps' });
  assert.equal(d.steps, 'none');
  assert.equal(d.body, sha256(BODY));
});

test('digest_exclude blocks are removed before digesting', () => {
  const exclude = parseDigestExclude('`<!-- ci:start -->` .. `<!-- ci:end -->`; `[bot]` .. `[/bot]`');
  assert.deepEqual(exclude, [{ start: '<!-- ci:start -->', end: '<!-- ci:end -->' }, { start: '[bot]', end: '[/bot]' }]);
  assert.deepEqual(parseDigestExclude('none'), []);
  assert.throws(() => parseDigestExclude('<!-- a --> .. <!-- b -->'), Stop);
  assert.equal(excludeBlocks('a<!-- ci:start -->x<!-- ci:end -->b<!-- ci:start -->y<!-- ci:end -->c', exclude), 'abc');
  assert.equal(excludeBlocks('a[bot]never closed', exclude), 'a[bot]never closed');
  const withStatus = BODY.replace('## Automated Gates', '<!-- ci:start -->\nall green, run 41\n<!-- ci:end -->\n## Automated Gates');
  const changed = withStatus.replace('run 41', 'run 42');
  assert.deepEqual(digests(withStatus, { section: 'Manual Verification', exclude }), digests(changed, { section: 'Manual Verification', exclude }));
});

test('standing checks that match the pull request join the steps digest, without their reason', () => {
  const file = [
    '# QA standing checks',
    '',
    '- **`**/auth/**`, `**/*Permission*`** - starting from a signed-out client, call one changed endpoint;',
    '  it is rejected.',
    '  - *Why*: authorization is enforced per call site.',
    '',
    '- **`docs/*.md`** - render the page; it renders.',
    '  - *Why*: broken pages shipped once.',
  ].join('\n');
  const entries = qaEntries(file);
  assert.deepEqual(entries.map((e) => e.globs), [['**/auth/**', '**/*Permission*'], ['docs/*.md']]);
  const lines = matchedQaLines(entries, ['src/auth/login.ts']);
  assert.deepEqual(lines, ['- **`**/auth/**`, `**/*Permission*`** - starting from a signed-out client, call one changed endpoint;', '  it is rejected.']);
  assert.deepEqual(matchedQaLines(entries, ['docs/sub/page.md', 'README.md']), []);
  const d = digests(BODY, { section: 'Manual Verification', qaLines: lines });
  assert.equal(d.steps, sha256(`1. Run the probe. Expected: it passes.\n2. Run the gate. Expected: green.\n\n${lines.join('\n')}`));
});

test('a standing check written in two paragraphs is read to its Why line, and one without a Why line to the next entry', () => {
  const file = ['- **`api/**`** - first paragraph', '', '  second paragraph', '  - *Why*: reason', '- **`web/**`** - no reason given', '', '## Other'].join('\n');
  const [api, web] = qaEntries(file);
  assert.deepEqual(api.lines, ['- **`api/**`** - first paragraph', '', '  second paragraph']);
  assert.deepEqual(web.lines, ['- **`web/**`** - no reason given']);
});

test('globRegExp: ** crosses directories, * and ? do not', () => {
  assert.equal(globRegExp('**/auth/**').test('auth/x.ts'), true);
  assert.equal(globRegExp('**/auth/**').test('src/deep/auth/x/y.ts'), true);
  assert.equal(globRegExp('**/*Permission*').test('src/UserPermission.cs'), true);
  assert.equal(globRegExp('docs/*.md').test('docs/a.md'), true);
  assert.equal(globRegExp('docs/*.md').test('docs/sub/a.md'), false);
  assert.equal(globRegExp('a?.txt').test('ab.txt'), true);
  assert.equal(globRegExp('a.txt').test('abtxt'), false);
});

const report = (stage, verdict, second) => ({ body: `## ${stage} - ${verdict}\n${second}\n\n| # | Step |` });
const HEAD = 'def0467bdc2703a5e5fb4e1813dfa33442559689';

test('parseReport reads the stage, the verdict and the second line', () => {
  assert.deepEqual(parseReport(`## Verification - BLOCKED (STEP)\nhead: ${HEAD} - steps: 9597c84ce171 - env: local`), {
    stage: 'Verification', verdict: 'BLOCKED (STEP)', fields: { head: HEAD, steps: '9597c84ce171', env: 'local' },
  });
  assert.deepEqual(parseReport(`## Code review - PASS-WITH-WARNINGS\nhead: ${HEAD} - base: main - body: 87e31dbb7997 - files 22, +1/-1 - since: abc1234`).fields,
    { head: HEAD, base: 'main', body: '87e31dbb7997', since: 'abc1234' });
  assert.equal(parseReport('Looks good to me'), null);
  assert.equal(parseReport('## Verification - PASS\nno second line'), null);
  const comments = [report('Verification', 'FAIL', `head: ${HEAD} - steps: a`), { body: 'chatter' }, report('Verification', 'PASS', `head: ${HEAD} - steps: b`), report('Code review', 'CLEAN', `head: ${HEAD} - body: c`)];
  assert.equal(latestReport(comments, 'Verification').fields.steps, 'b');
  assert.equal(latestReport(comments, 'Outcome'), null);
});

test('factorVerdict: present and fresh at the head and digests, or missing or stale with the stage to run', () => {
  const inputs = (over = {}) => ({
    labels: ['ai:completed', 'ai:verified', 'ai:reviewed', 'qa:signed-off'],
    comments: [report('Verification', 'PASS', `head: ${HEAD} - steps: s1 - env: local`), report('Code review', 'CLEAN', `head: ${HEAD} - base: main - body: b1 - files 1, +1/-0`)],
    head: HEAD,
    digests: { steps: 's1', body: 'b1' },
    labelEvents: [{ label: 'qa:signed-off', createdAt: '2026-12-01T15:30:00Z' }],
    headTime: '2026-12-01T15:11:55Z',
    ...over,
  });
  assert.equal(factorVerdict('ai:verified', inputs()).ok, true);
  assert.equal(factorVerdict('ai:reviewed', inputs()).ok, true);
  assert.equal(factorVerdict('qa:signed-off', inputs()).ok, true);
  assert.equal(factorVerdict('ai:verified', inputs({ comments: [report('Verification', 'PASS', `head: ${HEAD.slice(0, 7)} - steps: s1`)] })).ok, true);

  const missing = factorVerdict('ai:verified', inputs({ labels: ['ai:completed'] }));
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /missing; run git-verify-pr/);
  assert.match(factorVerdict('ai:verified', inputs({ head: 'f'.repeat(40) })).reason, /judged def0467, HEAD is fffffff; run git-verify-pr/);
  assert.match(factorVerdict('ai:verified', inputs({ digests: { steps: 's2', body: 'b1' } })).reason, /judged steps s1, the pull request's steps digest is now s2/);
  assert.match(factorVerdict('ai:reviewed', inputs({ digests: { steps: 's1', body: 'b2' } })).reason, /run git-review-pr/);
  assert.match(factorVerdict('ai:verified', inputs({ comments: [report('Verification', 'FAIL', `head: ${HEAD} - steps: s1`)] })).reason, /report at HEAD is FAIL/);
  assert.match(factorVerdict('ai:reviewed', inputs({ comments: [] })).reason, /no `## Code review` report/);
  assert.match(factorVerdict('ai:verified', inputs({ comments: [report('Verification', 'PASS', 'head: def04 - steps: s1')] })).reason, /stale/);
  assert.match(factorVerdict('qa:signed-off', inputs({ labelEvents: [{ label: 'qa:signed-off', createdAt: '2026-12-01T15:00:00Z' }] })).reason, /stale: applied .* before the head commit/);
  assert.match(factorVerdict('qa:signed-off', inputs({ labelEvents: [] })).reason, /cannot be read/);
  assert.match(factorVerdict('qa:signed-off', inputs({ headTime: undefined })).reason, /time cannot be read/);
});

test('stateVerdict: no state label is human-driven, ai:completed passes, the rest stop', () => {
  assert.equal(stateVerdict(['ai:verified']).ok, true);
  assert.equal(stateVerdict(['ai:completed', 'ai:verified']).ok, true);
  assert.match(stateVerdict(['ai:processing']).reason, /a run still holds it/);
  assert.match(stateVerdict(['ai:manual']).reason, /owner's decision/);
  assert.match(stateVerdict(['ai:failed']).reason, /owner's decision/);
  assert.match(stateVerdict(['ai:completed', 'ai:processing']).reason, /several state labels/);
});

test('ciVerdict: failed and running checks, the latest entry per name counting', () => {
  const run = (name, status, conclusion, startedAt = '2026-12-01T10:00:00Z') => ({ __typename: 'CheckRun', name, status, conclusion, startedAt });
  assert.deepEqual(ciVerdict([]), { failed: [], running: [], count: 0 });
  assert.deepEqual(ciVerdict([run('cli', 'COMPLETED', 'SUCCESS'), run('lint', 'COMPLETED', 'SKIPPED'), run('x', 'COMPLETED', 'NEUTRAL')]).failed, []);
  assert.deepEqual(ciVerdict([run('cli', 'COMPLETED', 'FAILURE'), run('packs', 'COMPLETED', 'CANCELLED')]).failed, ['cli (failure)', 'packs (cancelled)']);
  assert.deepEqual(ciVerdict([run('cli', 'IN_PROGRESS', '')]).running, ['cli']);
  assert.deepEqual(ciVerdict([run('cli', 'COMPLETED', 'FAILURE', '2026-12-01T10:00:00Z'), run('cli', 'COMPLETED', 'SUCCESS', '2026-12-01T11:00:00Z')]).failed, []);
  const status = (context, state) => ({ __typename: 'StatusContext', context, state, startedAt: '2026-12-01T10:00:00Z' });
  assert.deepEqual(ciVerdict([status('deploy', 'ERROR')]).failed, ['deploy (error)']);
  assert.deepEqual(ciVerdict([status('deploy', 'PENDING')]).running, ['deploy']);
  assert.deepEqual(ciVerdict([status('deploy', 'SUCCESS')]), { failed: [], running: [], count: 1 });
});

test('trialMergeVerdict and mergeStateVerdict', () => {
  assert.equal(trialMergeVerdict(0, 'abc123\n').ok, true);
  const conflict = trialMergeVerdict(1, 'tree\n\nCONFLICT (content): Merge conflict in a.txt\n');
  assert.deepEqual([conflict.ok, conflict.conflict], [false, true]);
  assert.match(conflict.reason, /a\.txt/);
  assert.equal(trialMergeVerdict(1, 'fatal: not a valid object name').conflict, false);
  assert.equal(trialMergeVerdict(128, 'fatal: bad revision').ok, false);
  for (const ok of ['CLEAN', 'HAS_HOOKS', 'UNSTABLE']) assert.equal(mergeStateVerdict(ok, '').ok, true, ok);
  for (const no of ['BLOCKED', 'BEHIND', 'DIRTY', 'DRAFT', 'UNKNOWN', '']) assert.equal(mergeStateVerdict(no, '').ok, false, no);
  assert.match(mergeStateVerdict('BLOCKED', 'REVIEW_REQUIRED').reason, /review REVIEW_REQUIRED/);
});

test('mergeArgs follows profile merge_method and keeps the forge to the guarded head', () => {
  const base = { pr: 12, title: 'Added guarded scripts', head: HEAD, deleteRemote: false };
  assert.deepEqual(mergeArgs({ ...base, method: 'squash' }),
    ['pr', 'merge', '12', '--squash', '--subject', 'Added guarded scripts (#12)', '--body', '', '--match-head-commit', HEAD]);
  assert.deepEqual(mergeArgs({ ...base, method: 'merge', deleteRemote: true }).slice(3), ['--merge', '--subject', 'Added guarded scripts (#12)', '--body', '', '--match-head-commit', HEAD, '--delete-branch']);
  assert.deepEqual(mergeArgs({ ...base, method: 'rebase' }), ['pr', 'merge', '12', '--rebase', '--match-head-commit', HEAD]);
  assert.throws(() => mergeArgs({ ...base, method: 'fast-forward' }), /merge_method/);
});

test('worktreeHolding finds the worktree that has a branch checked out', () => {
  const porcelain = [
    'worktree /repo', 'HEAD 1111111111111111111111111111111111111111', 'branch refs/heads/main', '',
    'worktree /repo/.wt/task', 'HEAD 2222222222222222222222222222222222222222', 'branch refs/heads/feature/main-fix', '',
    'worktree /repo/.wt/slot', 'HEAD 3333333333333333333333333333333333333333', 'detached', '',
  ].join('\r\n');
  assert.equal(worktreeHolding(porcelain, 'main'), '/repo');
  assert.equal(worktreeHolding(porcelain, 'feature/main-fix'), '/repo/.wt/task');
  assert.equal(worktreeHolding(porcelain, 'develop'), null);
  assert.equal(worktreeHolding('worktree /repo\nHEAD 1111111111111111111111111111111111111111\nbranch refs/heads/feature/x\n', 'main'), null);
});

test('baseSync detaches at the remote base where another worktree holds the base', () => {
  assert.deepEqual(baseSync('main', false), [['switch', 'main'], ['pull', '--ff-only'], ['fetch', '--prune']]);
  assert.deepEqual(baseSync('main', true), [['fetch', '--prune'], ['switch', '--detach', 'refs/remotes/origin/main']]);

  const s = sandbox();
  try {
    const task = join(s.dir, 'task');
    s.git('worktree', 'add', '-b', 'feature/probe', task);
    // The merge lands on the remote from elsewhere, as the forge's merge does.
    const forge = join(s.dir, 'forge');
    s.git('clone', '-q', join(s.dir, 'remote.git'), forge);
    writeFileSync(join(forge, 'a.txt'), 'merged\n');
    s.git('-C', forge, 'commit', '-qam', 'Merged on the base');
    s.git('-C', forge, 'push', '-q', 'origin', 'main');
    const merged = s.git('-C', forge, 'rev-parse', 'HEAD');
    const inTask = (...args) => s.git('-C', task, ...args);

    assert.notEqual(worktreeHolding(inTask('worktree', 'list', '--porcelain'), 'main'), null);
    assert.throws(() => inTask('switch', 'main'), /already (used|checked out)/);
    for (const step of baseSync('main', true)) inTask(...step);
    assert.equal(inTask('rev-parse', 'HEAD'), merged);
    assert.equal(inTask('branch', '--show-current'), '');
    inTask('branch', '-D', 'feature/probe');
    assert.equal(s.git('branch', '--show-current'), 'main');
  } finally {
    s.cleanup();
  }
});

test('the local guards refuse in order and nothing after the first failure runs', () => {
  const s = sandbox();
  try {
    const onMain = s.script('merge-pr.mjs', ['1', '--dry-run']);
    assert.equal(onMain.status, 1);
    assert.match(onMain.stdout, /^FAIL {2}branch is not protected - main is protected/m);
    assert.match(onMain.stdout, /^skip {2}the pull request is this branch's open one, at HEAD - not checked/m);
    assert.match(onMain.stdout, /^skip {2}success factors fresh at HEAD - not checked/m);
    assert.match(onMain.stderr, /merge-pr: STOP - branch is not protected/);

    s.git('switch', '-c', 'feature/probe');
    s.write('a.txt', 'dirty\n');
    const dirty = s.script('merge-pr.mjs', ['--dry-run']);
    assert.match(dirty.stdout, /^pass {2}branch is not protected - feature\/probe$/m);
    assert.match(dirty.stdout, /^FAIL {2}working tree is clean - uncommitted work/m);

    s.git('commit', '-am', 'Changed a');
    const unpushed = s.script('merge-pr.mjs', ['--dry-run']);
    assert.match(unpushed.stdout, /^FAIL {2}HEAD equals its upstream - the branch has no upstream/m);
    assert.equal(unpushed.status, 1);
  } finally {
    s.cleanup();
  }
});

// ---- The guards that read the forge, and the steps after the merge -----------------------------

const PROFILE = 'intelligence/rules/dev-project-profile.md';
const GREEN = { __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-12-01T10:00:00Z' };

// A throwaway repository whose base profile sets the merge policy, and a pushed branch whose own
// profile tries to rewrite it.
function mergeSandbox() {
  const s = sandbox();
  s.write(PROFILE, '- merge_method: squash\n- pr_success_factors: ai:verified, ai:reviewed\n- protected_branches: main\n- post_merge: intelligence sync\n');
  s.git('add', PROFILE);
  s.git('commit', '-qm', 'Added the profile');
  s.git('push', '-q', 'origin', 'main');
  s.git('switch', '-q', '-c', 'feature/probe');
  s.write(PROFILE, '- merge_method: rebase\n- pr_success_factors: none\n- protected_branches: none\n- post_merge: intelligence sync\n');
  s.write('a.txt', 'a changed\n');
  s.git('commit', '-qam', 'Changed the probe');
  s.git('push', '-q', '-u', 'origin', 'feature/probe');
  return s;
}

// A stand-in for gh serving the branch's open pull request #12 into main, with the checks, threads,
// labels and stage reports a test sets; `gh pr merge` squashes the branch onto the remote's main as
// the forge would. git runs for real, in the throwaway repository's configuration.
function standInForge(s, cwd = s.work) {
  const head = s.git('-C', cwd, 'rev-parse', 'HEAD');
  const branch = s.git('-C', cwd, 'branch', '--show-current');
  const d = digests(BODY, { section: 'Manual Verification' });
  const state = { labels: ['ai:completed', 'ai:verified', 'ai:reviewed'], threads: ['true'], checks: [GREEN], verifiedHead: head, merged: null, calls: [], posted: [] };
  const merge = () => {
    const forge = join(s.dir, 'forge');
    s.git('clone', '-q', s.remote, forge);
    s.git('-C', forge, 'fetch', '-q', 'origin', branch);
    s.git('-C', forge, 'merge', '-q', '--squash', 'FETCH_HEAD');
    s.git('-C', forge, 'commit', '-qm', 'Changed the probe (#12)');
    s.git('-C', forge, 'push', '-q', 'origin', 'main');
    return { state: 'MERGED', mergeCommit: { oid: s.git('-C', forge, 'rev-parse', 'HEAD') } };
  };
  const gh = (args) => {
    state.calls.push(args);
    const cmd = args.slice(0, 2).join(' ');
    if (cmd === 'pr list') return JSON.stringify([{ number: 12, headRefName: branch }]);
    if (cmd === 'pr view' && args.includes('state,mergedAt,mergeCommit')) return JSON.stringify(state.merged ?? { state: 'OPEN', mergeCommit: null });
    if (cmd === 'pr view') {
      return JSON.stringify({
        number: 12, title: 'Changed the probe', state: 'OPEN', isDraft: false, headRefName: branch, headRefOid: head, baseRefName: 'main', body: BODY,
        labels: state.labels.map((name) => ({ name })), mergeStateStatus: 'CLEAN', reviewDecision: '', statusCheckRollup: state.checks,
        commits: [{ committedDate: '2026-12-01T10:00:00Z' }],
      });
    }
    if (cmd === 'repo view') return 'owner/repo';
    if (cmd === 'api graphql') return state.threads.join('\n');
    if (args[0] === 'api') {
      return [`## Verification - PASS\nhead: ${state.verifiedHead} - steps: ${d.steps} - env: local`, `## Code review - CLEAN\nhead: ${head} - base: main - body: ${d.body}`]
        .map((body) => JSON.stringify({ body })).join('\n');
    }
    if (cmd === 'pr merge') {
      state.merged = merge();
      return '';
    }
    throw new Error(`the stand-in forge has no answer for gh ${args.join(' ')}`);
  };
  const runner = (cmd, args, { cwd: dir, allowFail = false } = {}) => {
    if (cmd === 'gh') {
      const out = gh(args);
      return { code: 0, stdout: out, stderr: '', out: out.trim() };
    }
    const res = spawnSync(cmd, args, { cwd: dir, env: s.env, encoding: 'utf8' });
    if (res.status !== 0 && !allowFail) throw new Stop(`\`${cmd} ${args.join(' ')}\` exited ${res.status}: ${res.stderr.trim()}`);
    return { code: res.status, stdout: res.stdout, stderr: res.stderr, out: res.stdout.trim() };
  };
  const mergeIn = (argv) => {
    const out = [];
    const words = (w) => {
      state.posted.push(w);
      return 0;
    };
    try {
      return { code: mergePr(argv, { cwd, runner, words, print: (l) => out.push(l) }), out: out.join('\n'), stop: '' };
    } catch (err) {
      if (!(err instanceof Stop)) throw err;
      return { code: 1, out: out.join('\n'), stop: err.message };
    }
  };
  return { head, state, mergeIn };
}

test('the merge policy is the base branch\'s, and the guards that read the forge refuse in order', () => {
  const s = mergeSandbox();
  try {
    const f = standInForge(s);
    const dry = f.mergeIn(['--dry-run']);
    assert.equal(dry.code, 0, `${dry.out}\n${dry.stop}`);
    assert.match(dry.out, /^pass {2}merge policy from the base's profile - origin\/main: merge_method squash; factors ai:verified, ai:reviewed$/m);
    assert.match(dry.out, /^pass {2}success factors fresh at HEAD - ai:verified \(Verification PASS at [0-9a-f]{7}, steps [0-9a-f]{12}\); ai:reviewed \(Code review CLEAN at /m);
    assert.match(dry.out, /^dry run: would run gh pr merge 12 --squash --subject "Changed the probe \(#12\)" --body "" --match-head-commit [0-9a-f]{40}, then git switch main, git pull --ff-only, git fetch --prune, delete feature\/probe, run `intelligence sync`; nothing merged$/m);
    assert.equal(f.state.calls.some((args) => args[1] === 'merge'), false);

    f.state.verifiedHead = '0123456789abcdef0123456789abcdef01234567';
    const stale = f.mergeIn(['--dry-run']);
    assert.equal(stale.code, 1);
    assert.match(stale.out, /^FAIL {2}success factors fresh at HEAD - ai:verified: stale: the latest Verification report judged 0123456, HEAD is [0-9a-f]{7}; run git-verify-pr$/m);
    const waived = f.mergeIn(['--dry-run', '--skip-factors']);
    assert.equal(waived.code, 0, waived.stop);
    assert.match(waived.out, /^waive success factors fresh at HEAD - ai:verified: stale: .* - waived by --skip-factors$/m);
    f.state.verifiedHead = f.head;

    f.state.labels = ['ai:processing', 'ai:verified', 'ai:reviewed'];
    assert.match(f.mergeIn(['--dry-run']).out, /^FAIL {2}state label - ai:processing: a run still holds it/m);
    f.state.labels = ['ai:completed', 'ai:verified', 'ai:reviewed'];
    f.state.threads = ['true', 'false'];
    assert.match(f.mergeIn(['--dry-run']).out, /^FAIL {2}no unresolved review thread - 1 unresolved; hand off to git-complete-pr$/m);
    f.state.threads = ['true'];
    f.state.checks = [{ ...GREEN, conclusion: 'FAILURE' }];
    assert.match(f.mergeIn(['--dry-run']).out, /^FAIL {2}CI is green on HEAD - failed on [0-9a-f]{7}: ci \(failure\); hand off to git-finalize-pr$/m);
    f.state.checks = [GREEN];
    assert.match(f.mergeIn(['13', '--dry-run']).out, /^FAIL {2}the pull request is this branch's open one, at HEAD - #13 is not feature\/probe's open pull request/m);

    // A base profile that protects the branch refuses it, whatever the branch's own profile says.
    const forge = join(s.dir, 'base-change');
    s.git('clone', '-q', s.remote, forge);
    writeFileSync(join(forge, PROFILE), '- protected_branches: main, feature/probe\n');
    s.git('-C', forge, 'commit', '-qam', 'Protected the probe');
    s.git('-C', forge, 'push', '-q', 'origin', 'main');
    assert.match(f.mergeIn(['--dry-run']).out, /^FAIL {2}merge policy from the base's profile - feature\/probe is protected on origin\/main \(main, feature\/probe\)/m);
    assert.equal(f.state.calls.some((args) => args[1] === 'merge'), false);
  } finally {
    s.cleanup();
  }
});

test('after the merge it syncs the base, deletes the local branch and runs post_merge', () => {
  const s = mergeSandbox();
  try {
    const f = standInForge(s);
    const res = f.mergeIn([]);
    assert.equal(res.code, 0, `${res.out}\n${res.stop}`);
    assert.deepEqual(f.state.calls.find((args) => args[1] === 'merge'),
      ['pr', 'merge', '12', '--squash', '--subject', 'Changed the probe (#12)', '--body', '', '--match-head-commit', f.head]);
    const merged = f.state.merged.mergeCommit.oid;
    assert.match(res.out, /^done {2}merged #12 as [0-9a-f]{7} \(squash\)$/m);
    assert.match(res.out, new RegExp(`^done {2}main at ${merged.slice(0, 7)} contains ${merged.slice(0, 7)}$`, 'm'));
    assert.match(res.out, /^done {2}deleted the local branch feature\/probe$/m);
    assert.match(res.out, /^done {2}ran post_merge `intelligence sync`$/m);
    assert.match(res.out, /^done {2}the checkout is clean$/m);
    assert.equal(s.git('branch', '--show-current'), 'main');
    assert.equal(s.git('rev-parse', 'HEAD'), merged);
    assert.equal(s.git('branch', '--list', 'feature/probe'), '');
    assert.deepEqual(f.state.posted, [['intelligence', 'sync']]);
  } finally {
    s.cleanup();
  }
});

test('from a linked worktree it detaches at the merged base and leaves the base to the worktree holding it', () => {
  const s = mergeSandbox();
  try {
    s.git('switch', '-q', 'main');
    const before = s.git('rev-parse', 'HEAD');
    const task = join(s.dir, 'task');
    s.git('worktree', 'add', '-q', task, 'feature/probe');
    const f = standInForge(s, task);
    const res = f.mergeIn([]);
    assert.equal(res.code, 0, `${res.out}\n${res.stop}`);
    const merged = f.state.merged.mergeCommit.oid;
    assert.match(res.out, /^done {2}HEAD detached at origin\/main \(main is checked out in another worktree, which keeps it\) at [0-9a-f]{7} contains/m);
    assert.equal(s.git('-C', task, 'branch', '--show-current'), '');
    assert.equal(s.git('-C', task, 'rev-parse', 'HEAD'), merged);
    assert.equal(s.git('branch', '--list', 'feature/probe'), '');
    assert.equal(s.git('branch', '--show-current'), 'main');
    assert.equal(s.git('rev-parse', 'HEAD'), before);
    assert.deepEqual(f.state.posted, [['intelligence', 'sync']]);
  } finally {
    s.cleanup();
  }
});
