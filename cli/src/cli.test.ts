import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { fullApply, main, parseArgs, runs, TAILS, UPGRADE_ARGS } from './cli.ts';
import { processes } from './connect.ts';
import { keyFingerprint } from './known-hosts.ts';
import { readRegistry } from './registry.ts';
import { linuxPath, type RunRequest } from './runner.ts';
import { fixtureProject, hostKeyLine, MANIFEST_TEXT, withTerminal } from './test-support.ts';
import { isWindows } from './util.ts';

async function inProject<T>(root: string, run: () => Promise<T>): Promise<T> {
  const previous = process.cwd();
  process.chdir(root);
  try {
    return await run();
  } finally {
    process.chdir(previous);
  }
}

async function capture(run: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  // The CLI writes text; the test runner's own frames to its parent pass through.
  process.stdout.write = ((chunk: unknown, ...rest: never[]) =>
    typeof chunk === 'string' ? (out.push(chunk), true) : stdout(chunk as Uint8Array, ...rest)) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string) => (err.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    return { code: await run(), out: out.join(''), err: err.join('') };
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
}

test('arguments: repeated flags, inline values, booleans and passthrough', () => {
  const parsed = parseArgs(['h1', '--role', 'a', '--role=b', '--yes', '--', '-v', '--diff']);
  assert.deepEqual(parsed.positional, ['h1']);
  assert.deepEqual(parsed.flags.get('role'), ['a', 'b']);
  assert.deepEqual(parsed.flags.get('yes'), ['true']);
  assert.deepEqual(parsed.passthrough, ['-v', '--diff']);
  assert.throws(() => parseArgs(['--role']), /--role needs a value/);
});

// PowerShell drops a bare -- before npm's infra.ps1 shim starts node: these are the argv the CLI then receives.
test('arguments without --: ssh takes every word after the host as the remote command', () => {
  const ssh = TAILS.get('ssh');
  for (const [argv, command] of [
    [['web-01', 'uname', '-a'], ['uname', '-a']],
    [['web-01', '--', 'uname', '-a'], ['uname', '-a']],
    [['web-01', 'ls', '--', 'x'], ['ls', '--', 'x']],
    [['web-01', 'docker', '--help'], ['docker', '--help']],
    [['web-01', '--version'], ['--version']],
    [['web-01'], []],
  ]) {
    const parsed = parseArgs(argv!, ssh);
    assert.deepEqual(parsed.positional, ['web-01'], argv!.join(' '));
    assert.deepEqual(parsed.passthrough, command, argv!.join(' '));
    assert.equal(parsed.flags.size, 0, argv!.join(' '));
  }
});

test('arguments without --: plan, apply, check and run pass from the first argument they do not take', () => {
  const plan = parseArgs(['web-01', '--role', 'a', '--first-apply', '--list-tasks', '--role', 'b'], TAILS.get('plan'));
  assert.deepEqual(plan.positional, ['web-01']);
  assert.deepEqual(plan.flags.get('role'), ['a']);
  assert.deepEqual(plan.passthrough, ['--list-tasks', '--role', 'b']);
  const apply = parseArgs(['web-01', '--yes', '-vC', '-e', 'x=1'], TAILS.get('apply'));
  assert.deepEqual([apply.flags.get('yes'), apply.passthrough], [['true'], ['-vC', '-e', 'x=1']]);
  assert.deepEqual(parseArgs(['web-01', '--yes'], TAILS.get('plan')).passthrough, ['--yes']);
  assert.deepEqual(parseArgs(['web-01', '--diff'], TAILS.get('check')).passthrough, ['--diff']);
  const run = parseArgs(['maintenance.yml', 'web-01', '--check'], TAILS.get('run'));
  assert.deepEqual([run.positional, run.passthrough], [['maintenance.yml', 'web-01'], ['--check']]);
  // Help stays the CLI's own; an explicit -- still separates as before.
  assert.deepEqual(parseArgs(['web-01', '-h'], TAILS.get('plan')).flags.get('help'), ['true']);
  assert.deepEqual(parseArgs(['web-01', '--role=a', '--', '--help'], TAILS.get('plan')).passthrough, ['--help']);
});

test('ssh, plan and apply without -- reach the run instead of the usage', async () => {
  const fixture = fixtureProject();
  try {
    for (const argv of [['ssh', 'demo-staging-01', 'uname', '-a'], ['plan', 'demo-staging-01', '--list-tasks'], ['apply', 'demo-staging-01', '--list-tasks']]) {
      await assert.rejects(inProject(fixture.root, () => main(argv)), /demo-staging-01 has no address/, argv.join(' '));
    }
  } finally {
    fixture.cleanup();
  }
  const plan = await firstRun(['plan', 'demo-staging-01', '--first-apply', '--list-tasks']);
  assert.deepEqual(plan.requests[0]!.args!.slice(-3), ['--check', '--diff', '--list-tasks']);
  const apply = await firstRun(['apply', 'demo-staging-01', '--first-apply', '--yes', '-v', '--check']);
  assert.deepEqual(apply.requests[0]!.args!.slice(-2), ['-v', '--check']);
  assert.equal(apply.after, apply.before);
  await assert.rejects(firstRun(['check', 'demo-dev-01', '-l', 'all']), /the CLI sets the inventory and the limit/);
});

test('validate passes a conforming project and fails a broken one', async () => {
  const good = fixtureProject();
  const bad = fixtureProject({ 'ansible/site.yml': '[]\n' });
  try {
    const ok = await inProject(good.root, () => capture(() => main(['validate'])));
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /OK demo: 2 host\(s\) conform/);
    const failed = await inProject(bad.root, () => capture(() => main(['validate'])));
    assert.equal(failed.code, 1);
    assert.match(failed.err, /FAIL ansible\/site\.yml/);
  } finally {
    good.cleanup();
    bad.cleanup();
  }
});

test('status lists the lock, hosts and targets without printing addresses', async () => {
  const fixture = fixtureProject();
  try {
    const result = await inProject(fixture.root, () => capture(() => main(['status'])));
    assert.equal(result.code, 0);
    assert.match(result.out, /locked\s+v0\.5\.0 aaaaaaaaaaaa/);
    assert.match(result.out, /demo-dev-01\s+dev\s+active\s+set/);
    assert.match(result.out, /demo1\s+demo-dev-01\s+coder \(direct\)/);
    assert.doesNotMatch(result.out, /10\.0\.0\.5/);
  } finally {
    fixture.cleanup();
  }
});

test('render writes the generated files of one host', async () => {
  const fixture = fixtureProject();
  const out = mkdtempSync(join(tmpdir(), 'infra-render-'));
  try {
    const result = await inProject(fixture.root, () => capture(() => main(['render', 'demo-dev-01', '--out', out])));
    assert.equal(result.code, 0, result.err);
    for (const name of ['ansible.cfg', 'inventory.yml', 'site-demo-dev-01.yml', 'check-demo-dev-01.yml']) assert.ok(existsSync(join(out, name)), name);
  } finally {
    fixture.cleanup();
    rmSync(out, { recursive: true, force: true });
  }
});

test('host add declares a planned host; remove takes it back out', async () => {
  const fixture = fixtureProject();
  try {
    await inProject(fixture.root, () => capture(() => main(['host', 'add', 'demo-cicd-01', '--class', 'cicd', '--provider', 'proxmox', '--role', 'host_base', '--role', 'container_engine'])));
    const manifest = parse(readFileSync(join(fixture.root, 'infra.yaml'), 'utf8'));
    assert.deepEqual(manifest.hosts['demo-cicd-01'], { class: 'cicd', provider: 'proxmox', status: 'planned', roles: ['host_base', 'container_engine'] });
    assert.ok(existsSync(join(fixture.root, 'ansible/host_vars/demo-cicd-01.yml')));
    assert.match(readFileSync(join(fixture.root, '.env.example'), 'utf8'), /^INFRA_DEMO_CICD_01_ADDRESS=$/m);
    const valid = await inProject(fixture.root, () => capture(() => main(['validate'])));
    assert.equal(valid.code, 0, valid.err);

    await inProject(fixture.root, () => capture(() => main(['host', 'remove', 'demo-cicd-01'])));
    assert.equal(parse(readFileSync(join(fixture.root, 'infra.yaml'), 'utf8')).hosts['demo-cicd-01'], undefined);
    assert.doesNotMatch(readFileSync(join(fixture.root, '.env.example'), 'utf8'), /DEMO_CICD_01/);
    // Comments in the manifest survive an edit.
    assert.equal(readFileSync(join(fixture.root, 'infra.yaml'), 'utf8').includes('connect:'), true);
  } finally {
    fixture.cleanup();
  }
});

test('an active host is retired before it can be removed', async () => {
  const fixture = fixtureProject();
  try {
    await assert.rejects(inProject(fixture.root, () => main(['host', 'remove', 'demo-dev-01'])), /is active; retire it first/);
    await inProject(fixture.root, () => capture(() => main(['host', 'retire', 'demo-staging-01'])));
    assert.equal(parse(readFileSync(join(fixture.root, 'infra.yaml'), 'utf8')).hosts['demo-staging-01'].status, 'retired');
    await assert.rejects(inProject(fixture.root, () => main(['check', 'demo-staging-01'])), /is retired/);
  } finally {
    fixture.cleanup();
  }
});

test('runs refuse what the CLI owns, unknown roles, and a host without an address', async () => {
  const fixture = fixtureProject();
  try {
    await assert.rejects(inProject(fixture.root, () => main(['check', 'demo-dev-01', '--', '--limit', 'all'])), /the CLI sets the inventory and the limit/);
    await assert.rejects(inProject(fixture.root, () => main(['plan', 'demo-dev-01', '--role', 'swarm_node'])), /has no role 'swarm_node'/);
    await assert.rejects(inProject(fixture.root, () => main(['apply', 'demo-staging-01', '--yes'])), /has no address/);
    await assert.rejects(inProject(fixture.root, () => main(['apply', 'demo-dev-01', '--first-apply', '--yes'])), /--first-apply is for a planned host/);
  } finally {
    fixture.cleanup();
  }
});

/** Runs one CLI command against a planned, addressed demo-staging-01 with a recording runner in place of Ansible. */
async function firstRun(argv: string[], code = 0): Promise<{ before: string; after: string; requests: RunRequest[]; err: string }> {
  const fixture = fixtureProject({ '.env': 'INFRA_DEMO_DEV_01_ADDRESS=10.0.0.5\nINFRA_DEMO_STAGING_01_ADDRESS=10.0.0.6\nINFRA_BACKUP_ENDPOINT=https://s3.example.invalid\n' });
  const requests: RunRequest[] = [];
  const original = runs.runner;
  runs.runner = async (request) => (requests.push(request), { code, stdout: '' });
  process.env.DEMO_TOKEN = 'not-a-secret';
  try {
    const before = readFileSync(join(fixture.root, 'infra.yaml'), 'utf8');
    const result = await inProject(fixture.root, () => capture(() => main(argv)));
    return { before, after: readFileSync(join(fixture.root, 'infra.yaml'), 'utf8'), requests, err: result.err };
  } finally {
    runs.runner = original;
    delete process.env.DEMO_TOKEN;
    fixture.cleanup();
  }
}

/** The lines that differ between two texts of the same length, as [before, after] pairs. */
function changedLines(before: string, after: string): string[][] {
  const a = before.split('\n');
  const b = after.split('\n');
  assert.equal(a.length, b.length);
  return a.flatMap((line, index) => (line === b[index] ? [] : [[line, b[index]!]]));
}

test('plan --first-apply is the dry run of a planned host and writes nothing', async () => {
  const run = await firstRun(['plan', 'demo-staging-01', '--first-apply']);
  assert.equal(run.after, run.before);
  assert.equal(run.requests.length, 1);
  assert.deepEqual(run.requests[0]!.args!.slice(-2), ['--check', '--diff']);
  assert.equal(parse(run.requests[0]!.bundle!.files.get('run-vars.yml')!).infra_first_apply, true);
  const active = await firstRun(['plan', 'demo-dev-01', '--first-apply']).catch((error: Error) => error);
  assert.match(String(active), /--first-apply is for a planned host/);
});

test('apply --first-apply in check mode, diff-only or on a subset leaves the host planned', async () => {
  for (const extra of [['--', '--check'], ['--', '-C'], ['--', '-vC'], ['--', '--diff-only'], ['--', '--tags', 'host_base'], ['--role', 'host_base']]) {
    const run = await firstRun(['apply', 'demo-staging-01', '--first-apply', '--yes', ...extra]);
    assert.equal(run.requests.length, 1, extra.join(' '));
    assert.equal(run.after, run.before, extra.join(' '));
    assert.match(run.err, /stays planned/);
  }
  const failed = await firstRun(['apply', 'demo-staging-01', '--first-apply', '--yes'], 2);
  assert.equal(failed.after, failed.before);
});

test('a full first apply sets the host active by changing its status line only', async () => {
  const run = await firstRun(['apply', 'demo-staging-01', '--first-apply', '--yes', '--', '-v', '--diff', '-e', 'x=-C']);
  assert.deepEqual(changedLines(run.before, run.after), [['    status: planned', '    status: active']]);
});

/**
 * infra trust against demo-dev-01 (10.0.0.5, port 2222) with a recording runner that presents one key line, or refuses
 * with the code given; the workstation's known_hosts is the file named, never the operator's own.
 */
async function trustRun(argv: string[], known: string, presented: string, code = 0): Promise<{ code: number; err: string; requests: RunRequest[]; error?: Error }> {
  const fixture = fixtureProject();
  const requests: RunRequest[] = [];
  const original = runs.runner;
  runs.runner = async (request) => (requests.push(request), { code, stdout: code === 0 ? `INFRA_KNOWN_HOST ${presented}\n` : '' });
  process.env.INFRA_WINDOWS_KNOWN_HOSTS = known;
  try {
    const result = await inProject(fixture.root, () => capture(() => main(argv)));
    return { code: result.code, err: result.err, requests };
  } catch (error) {
    return { code: -1, err: '', requests, error: error as Error };
  } finally {
    runs.runner = original;
    delete process.env.INFRA_WINDOWS_KNOWN_HOSTS;
    fixture.cleanup();
  }
}

test('trust takes the host and an optional fingerprint and hands the runner the address, port and known_hosts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'infra-trust-'));
  const known = join(dir, 'known_hosts');
  const runnerKnown = join(dir, 'runner_known_hosts');
  const line = hostKeyLine('[10.0.0.5]:2222');
  process.env.INFRA_KNOWN_HOSTS = runnerKnown;
  try {
    const presented = await trustRun(['trust', 'demo-dev-01'], known, line);
    assert.equal(presented.code, 0, presented.err);
    assert.deepEqual(
      presented.requests.map((request) => [request.mode, request.env]),
      [['trust', { INFRA_TRUST_ADDRESS: '10.0.0.5', INFRA_TRUST_PORT: '2222', INFRA_TRUST_FINGERPRINT: '', INFRA_KNOWN_HOSTS: linuxPath(runnerKnown) }]],
    );
    const pinned = await trustRun(['trust', 'demo-dev-01', keyFingerprint(line)], known, line);
    assert.equal(pinned.code, 0, pinned.err);
    assert.equal(pinned.requests[0]!.env!.INFRA_TRUST_FINGERPRINT, keyFingerprint(line));

    for (const [argv, refusal] of [
      [['trust', 'demo-dev-01', 'SHA256:short'], /SHA256:short is not a fingerprint: SHA256:<43 characters>/],
      [['trust'], /usage: infra trust <host> \[SHA256:<fingerprint>\]/],
      [['trust', 'demo-dev-01', keyFingerprint(line), 'more'], /usage: infra trust <host> \[SHA256:<fingerprint>\]/],
    ] as const) {
      const refused = await trustRun([...argv], known, line);
      assert.match(String(refused.error), refusal);
      assert.equal(refused.requests.length, 0);
    }
  } finally {
    delete process.env.INFRA_KNOWN_HOSTS;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('trust mirrors the key into the workstation known_hosts on Windows: first, unchanged, changed, matched and refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'infra-trust-'));
  const known = join(dir, 'known_hosts');
  const other = hostKeyLine('other.example');
  writeFileSync(known, `${other}\n`);
  const read = (): string => readFileSync(known, 'utf8');
  const key = (): string => hostKeyLine('[10.0.0.5]:2222');
  try {
    const first = key();
    const recorded = await trustRun(['trust', 'demo-dev-01'], known, first);
    assert.equal(recorded.code, 0, recorded.err);
    if (isWindows) {
      assert.equal(read(), `${other}\n${first}\n`);
      assert.ok(recorded.err.includes(`recorded [10.0.0.5]:2222 ${keyFingerprint(first)} in ${known}`), recorded.err);
    } else {
      // Elsewhere the runner's known_hosts is the workstation's own: nothing to mirror.
      assert.equal(read(), `${other}\n`);
    }

    const before = read();
    const unchanged = await trustRun(['trust', 'demo-dev-01'], known, first);
    assert.equal(unchanged.code, 0, unchanged.err);
    assert.equal(read(), before);
    if (isWindows) assert.ok(unchanged.err.includes(`[10.0.0.5]:2222 is unchanged (${keyFingerprint(first)})`), unchanged.err);

    const second = key();
    const changed = await trustRun(['trust', 'demo-dev-01'], known, second);
    assert.equal(changed.code, 0, changed.err);
    if (isWindows) {
      assert.equal(read(), `${other}\n${second}\n`);
      assert.ok(changed.err.includes(`warning: the host key of [10.0.0.5]:2222 changed from ${keyFingerprint(first)} to ${keyFingerprint(second)}`), changed.err);
    }

    const third = key();
    const matched = await trustRun(['trust', 'demo-dev-01', keyFingerprint(third)], known, third);
    assert.equal(matched.code, 0, matched.err);
    if (isWindows) assert.equal(read(), `${other}\n${third}\n`);

    const settled = read();
    const refused = await trustRun(['trust', 'demo-dev-01', keyFingerprint(third)], known, key(), 2);
    assert.equal(refused.code, 2);
    assert.equal(read(), settled);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fullApply reads check mode, listings and subsets in the arguments for ansible-playbook', () => {
  for (const args of [[], ['-v'], ['--diff'], ['-D'], ['-e', 'a=b'], ['-eC=1'], ['--extra-vars=--check']]) assert.equal(fullApply(args), true, args.join(' '));
  for (const args of [['--check'], ['-C'], ['-DC'], ['--diff-only'], ['--syntax-check'], ['--list-tasks'], ['-t', 'x'], ['--tags=x'], ['--skip-tags', 'x'], ['--start-at-task', 'x']]) {
    assert.equal(fullApply(args), false, args.join(' '));
  }
});

test('manifest edits keep every other line byte for byte', async () => {
  const fixture = fixtureProject();
  const path = join(fixture.root, 'infra.yaml');
  const block = '  demo-cicd-01:\n    class: cicd\n    status: planned\n    roles: [host_base, container_engine]\n';
  try {
    const before = readFileSync(path, 'utf8');
    await inProject(fixture.root, () => capture(() => main(['host', 'retire', 'demo-staging-01'])));
    const retired = readFileSync(path, 'utf8');
    assert.deepEqual(changedLines(before, retired), [['    status: planned', '    status: retired']]);

    await inProject(fixture.root, () => capture(() => main(['host', 'add', 'demo-cicd-01', '--class', 'cicd', '--role', 'host_base', '--role', 'container_engine'])));
    const added = readFileSync(path, 'utf8');
    assert.ok(added.includes(`${block}connect:\n`), added);
    assert.equal(added.replace(block, ''), retired);

    await inProject(fixture.root, () => capture(() => main(['host', 'remove', 'demo-cicd-01'])));
    assert.equal(readFileSync(path, 'utf8'), retired);
    await inProject(fixture.root, () => capture(() => main(['host', 'remove', 'demo-staging-01'])));
    const removed = readFileSync(path, 'utf8');
    assert.equal(parse(removed).hosts['demo-staging-01'], undefined);
    assert.ok(removed.includes('    roles: [host_base, dev_workstation, container_engine, local_gateway]\n'));
    assert.ok(removed.includes('      - { role: local_gateway, tasks_from: postflight }\nconnect:\n'));
  } finally {
    fixture.cleanup();
  }
});

test('host add fills an empty hosts: {} and keeps CRLF line ends', async () => {
  const manifest = MANIFEST_TEXT.replace(/hosts:[\s\S]*$/, 'hosts: {}\n').replace(/\n/g, '\r\n');
  const fixture = fixtureProject({ 'infra.yaml': manifest });
  const path = join(fixture.root, 'infra.yaml');
  try {
    await inProject(fixture.root, () => capture(() => main(['host', 'add', 'demo-dev-02', '--class', 'dev'])));
    const text = readFileSync(path, 'utf8');
    assert.ok(text.endsWith('hosts:\r\n  demo-dev-02:\r\n    class: dev\r\n    status: planned\r\n'), JSON.stringify(text));
    assert.ok(text.includes('  values: [BACKUP_ENDPOINT]\r\n'));
  } finally {
    fixture.cleanup();
  }
});

test('upgrade installs the latest CLI through npm, outside any project, and passes its exit code', async () => {
  const root = mkdtempSync(join(tmpdir(), 'infra-upgrade-'));
  const calls: string[][] = [];
  const original = runs.npm;
  try {
    for (const code of [0, 3]) {
      runs.npm = (args) => (calls.push(args), code);
      const result = await inProject(root, () => capture(() => main(['upgrade'])));
      assert.equal(result.code, code);
    }
    assert.deepEqual(calls, [UPGRADE_ARGS, UPGRADE_ARGS]);
    assert.deepEqual(UPGRADE_ARGS, ['install', '-g', '@ainova-systems/infra@latest']);
    await assert.rejects(main(['upgrade', 'next']), /usage: infra upgrade/);
    await assert.rejects(main(['upgrade', '--', '--force']), /usage: infra upgrade/);
    await assert.rejects(main(['upgrade', '--yes']), /unknown option --yes/);
    assert.equal(calls.length, 2);
  } finally {
    runs.npm = original;
    rmSync(root, { recursive: true, force: true });
  }
});

test('link makes targets reachable from anywhere; unlink removes the project', async () => {
  const fixture = fixtureProject();
  const config = mkdtempSync(join(tmpdir(), 'infra-config-'));
  process.env.INFRA_CONFIG_DIR = config;
  try {
    await inProject(fixture.root, () => capture(() => main(['link'])));
    assert.equal(readRegistry().demo, fixture.root);
    await capture(() => main(['unlink', 'demo']));
    assert.deepEqual(readRegistry(), {});
  } finally {
    delete process.env.INFRA_CONFIG_DIR;
    fixture.cleanup();
    rmSync(config, { recursive: true, force: true });
  }
});

test('init creates a manifest a fresh project validates against once locked', async () => {
  const root = mkdtempSync(join(tmpdir(), 'infra-init-'));
  try {
    const result = await inProject(root, () => capture(() => main(['init', '--project', 'fresh'])));
    assert.equal(result.code, 0);
    const manifest = parse(readFileSync(join(root, 'infra.yaml'), 'utf8'));
    assert.equal(manifest.project, 'fresh');
    assert.equal(manifest.contract, 1);
    await assert.rejects(inProject(root, () => main(['init'])), /already exists/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A project whose targets demo1 and demo2 on demo-dev-01 both declare app; demo2 names its command. */
function uiFixture(port: number, command = 'ops') {
  return fixtureProject({
    'infra.yaml': MANIFEST_TEXT.replace('  demo1: { host: demo-dev-01, account: coder, direct: true }\n', `  demo1: { host: demo-dev-01, account: coder, direct: true, ui: { app: ${port} } }\n`).replace(
      '  demo2: { host: demo-dev-01, account: other }\n',
      `  demo2: { host: demo-dev-01, account: other, ui: { app: ${port}, docs: 5081 }, command: ${command} }\n`,
    ),
  });
}

/** Runs at a terminal with an empty registry and profile directory, the browser recorded instead of started. */
async function operator<T>(run: (dirs: { config: string; profiles: string; browser: string[] }) => Promise<T>): Promise<T> {
  const config = mkdtempSync(join(tmpdir(), 'infra-config-'));
  const profiles = mkdtempSync(join(tmpdir(), 'infra-profiles-'));
  const browser: string[] = [];
  const original = processes.browser;
  process.env.INFRA_CONFIG_DIR = config;
  process.env.INFRA_PROFILE_DIR = profiles;
  processes.browser = (url) => void browser.push(url);
  try {
    return await withTerminal(true, undefined, () => run({ config, profiles, browser }));
  } finally {
    processes.browser = original;
    delete process.env.INFRA_CONFIG_DIR;
    delete process.env.INFRA_PROFILE_DIR;
    rmSync(config, { recursive: true, force: true });
    rmSync(profiles, { recursive: true, force: true });
  }
}

test('ui lists every UI with its target; a name two targets declare needs --target', async () => {
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  const fixture = uiFixture(port);
  try {
    await operator(async ({ browser }) => {
      const listed = await inProject(fixture.root, () => capture(() => main(['ui'])));
      assert.equal(listed.code, 0, listed.err);
      assert.match(listed.out, /^UI\s+TARGET\s+PROJECT\s+URL\n/);
      assert.ok(listed.out.includes(`app   demo1   demo     http://127.0.0.1:${port}/\n`), listed.out);
      assert.ok(listed.out.includes(`app   demo2   demo     http://127.0.0.1:${port}/\n`), listed.out);
      assert.match(listed.out, /^docs\s+demo2\s+demo\s+http:\/\/127\.0\.0\.1:5081\/$/m);
      await assert.rejects(inProject(fixture.root, () => main(['ui', 'app'])), /UI 'app' is declared by the targets demo1 \(demo\), demo2 \(demo\); name one with --target <target>/);
      await assert.rejects(inProject(fixture.root, () => main(['ui', 'nosuch'])), /no UI 'nosuch' \(UIs: app, docs\)/);
      // The port listens: the browser opens and nothing reads the operator env.
      const opened = await inProject(fixture.root, () => capture(() => main(['ui', 'app', '--target', 'demo2'])));
      assert.equal(opened.code, 0, opened.err);
      assert.equal(opened.out, `http://127.0.0.1:${port}/\n`);
      const viaTarget = await inProject(fixture.root, () => capture(() => main(['connect', 'demo2', 'ui', 'app'])));
      assert.equal(viaTarget.code, 0, viaTarget.err);
      assert.deepEqual(browser, [`http://127.0.0.1:${port}/`, `http://127.0.0.1:${port}/`]);
      const targetList = await inProject(fixture.root, () => capture(() => main(['connect', 'demo2', 'ui'])));
      assert.equal(targetList.out, `app   http://127.0.0.1:${port}/\ndocs  http://127.0.0.1:5081/\n`);
      await assert.rejects(inProject(fixture.root, () => main(['connect', 'demo2', 'ui', 'app', '--local-port', '9'])), /port arguments belong to the web action/);
    });
  } finally {
    server.close();
    fixture.cleanup();
  }
});

test('ui resolves the linked projects from any directory', async () => {
  const fixture = uiFixture(5080);
  const elsewhere = mkdtempSync(join(tmpdir(), 'infra-elsewhere-'));
  try {
    await operator(async () => {
      await inProject(fixture.root, () => capture(() => main(['link'])));
      const listed = await inProject(elsewhere, () => capture(() => main(['ui', '--target', 'demo2'])));
      assert.equal(listed.code, 0, listed.err);
      assert.equal(listed.out.trim().split('\n').length, 3);
      await assert.rejects(inProject(elsewhere, () => main(['ui', 'docs', '--target', 'demo1'])), /no UI 'docs' \(UIs: app\)/);
      await assert.rejects(inProject(elsewhere, () => main(['ui', '--target', 'nosuch'])), /no connect target 'nosuch' with a ui/);
    });
  } finally {
    fixture.cleanup();
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test('connect --project takes that project\'s target, from another project or where two linked projects share the name', async () => {
  const demo = uiFixture(5080);
  const shop = uiFixture(5090);
  writeFileSync(join(shop.root, 'infra.yaml'), readFileSync(join(shop.root, 'infra.yaml'), 'utf8').replace('project: demo', 'project: shop'));
  const elsewhere = mkdtempSync(join(tmpdir(), 'infra-elsewhere-'));
  const listing = (port: number) => `app   http://127.0.0.1:${port}/\ndocs  http://127.0.0.1:5081/\n`;
  try {
    await operator(async () => {
      await inProject(demo.root, () => capture(() => main(['link'])));
      await inProject(shop.root, () => capture(() => main(['link'])));
      // Without --project the current project's target wins, and outside a project a shared name is ambiguous.
      assert.equal((await inProject(shop.root, () => capture(() => main(['connect', 'demo2', 'ui'])))).out, listing(5090));
      await assert.rejects(inProject(elsewhere, () => main(['connect', 'demo2', 'ui'])), /target demo2 exists in demo and shop/);
      const fromShop = await inProject(shop.root, () => capture(() => main(['connect', 'demo2', 'ui', '--project', 'demo'])));
      assert.equal(fromShop.code, 0, fromShop.err);
      assert.equal(fromShop.out, listing(5080));
      assert.equal((await inProject(elsewhere, () => capture(() => main(['connect', 'demo2', 'ui', '--project', 'shop'])))).out, listing(5090));
      assert.equal((await inProject(demo.root, () => capture(() => main(['connect', 'demo2', 'ui', '--project', 'demo'])))).out, listing(5080));
      await assert.rejects(inProject(elsewhere, () => main(['connect', 'demo2', 'ui', '--project', 'nosuch'])), /no connect target 'demo2' in project nosuch/);
      await assert.rejects(inProject(shop.root, () => main(['connect', 'nosuch', 'ui', '--project', 'demo'])), /no connect target 'nosuch' in project demo/);
    });
  } finally {
    demo.cleanup();
    shop.cleanup();
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test('setup installs dev, ui and the project command, idempotently, and follows a renamed command', async () => {
  const fixture = uiFixture(5080);
  try {
    await operator(async ({ profiles }) => {
      const files = ['WindowsPowerShell', 'PowerShell'].map((edition) => join(profiles, edition, 'profile.ps1'));
      const read = () => files.map((file) => readFileSync(file, 'utf8'));
      const result = await inProject(fixture.root, () => capture(() => main(['setup'])));
      assert.equal(result.code, 0, result.err);
      for (const text of read()) {
        assert.match(text, /^# BEGIN infra dev\r\nfunction global:dev \{ infra connect @args \}\r\n# END infra dev\r\n/m);
        assert.match(text, /^# BEGIN infra ui\r\nfunction global:ui \{ infra ui @args \}\r\n# END infra ui\r\n/m);
        assert.match(text, /^# BEGIN infra command demo\/ops\r\nfunction global:ops \{ infra connect demo2 ui --project demo @args \}\r\n# END infra command demo\/ops\r\n/m);
      }
      const first = read();
      await inProject(fixture.root, () => capture(() => main(['setup'])));
      assert.deepEqual(read(), first);

      const manifest = join(fixture.root, 'infra.yaml');
      writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('command: ops', 'command: abc'));
      await inProject(fixture.root, () => capture(() => main(['setup'])));
      for (const text of read()) {
        assert.match(text, /function global:abc \{ infra connect demo2 ui --project demo @args \}/);
        assert.doesNotMatch(text, /ops/);
      }
    });
  } finally {
    fixture.cleanup();
  }
});
