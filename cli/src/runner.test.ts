import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { keyFingerprint } from './known-hosts.ts';
import { RUNNER, relayRunnerOutput, runnerStdio } from './runner.ts';
import { hashedName, hostKeyLine } from './test-support.ts';
import { isWindows } from './util.ts';

/**
 * runner.sh is the Linux half of the CLI: these tests start it with a bash that sees this process's environment and
 * has ssh-keygen - any Linux machine, Git Bash on Windows. WSL's bash.exe sees neither, so only there they skip.
 */
const usable = spawnSync('bash', ['-c', 'test "$INFRA_PROBE" = 1 && command -v ssh-keygen'], { env: { ...process.env, INFRA_PROBE: '1' } }).status === 0;
const skip = isWindows && !usable ? 'needs a bash that sees this environment and has ssh-keygen (Git Bash)' : false;

const HOST = '[127.0.0.1]:2222';
const posix = (path: string): string => path.replace(/\\/g, '/');

interface Trust {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * A throwaway home and known_hosts file, and a stub ssh-keyscan on PATH that presents one key line: trust mode runs
 * against them, so no host is reached and the operator's own known_hosts is never read or written.
 */
function withHost(run: (host: { known: string; present: (line: string | undefined) => void; trust: (fingerprint?: string) => Trust; args: () => string }) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'infra-runner-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'ssh-keyscan'), `#!/bin/sh\nprintf '%s\\n' "$*" > "\${0%/*}/args"\nprintf '# 127.0.0.1:2222 SSH-2.0-stub\\n'\ncat "\${0%/*}/presented"\n`, { mode: 0o755 });
  const known = join(dir, 'known_hosts');
  const home = join(dir, 'home');
  try {
    run({
      known,
      present: (line) => writeFileSync(join(bin, 'presented'), line === undefined ? '' : `${line}\n`),
      trust: (fingerprint = '') => {
        const result = spawnSync('bash', [posix(RUNNER)], {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}${delimiter}${process.env.PATH}`,
            HOME: posix(home),
            INFRA_MODE: 'trust',
            INFRA_CACHE: posix(join(dir, 'cache')),
            INFRA_KNOWN_HOSTS: posix(known),
            INFRA_TRUST_ADDRESS: '127.0.0.1',
            INFRA_TRUST_PORT: '2222',
            INFRA_TRUST_FINGERPRINT: fingerprint,
          },
        });
        return { code: result.status, stdout: result.stdout, stderr: result.stderr };
      },
      args: () => readFileSync(join(bin, 'args'), 'utf8').trim(),
    });
    assert.equal(existsSync(join(home, '.ssh')), false, 'the default known_hosts was touched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Lines of other hosts - the same address on port 22 and on another port among them - a comment and a blank line. */
function others(): string[] {
  return [hostKeyLine('other.example'), hostKeyLine('127.0.0.1'), '# kept as written', '', hostKeyLine('[127.0.0.1]:2200')];
}

test('trust without a fingerprint records the key the host presents and prints its fingerprint', { skip }, () => {
  withHost(({ known, present, trust, args }) => {
    const line = hostKeyLine(HOST);
    present(line);
    const result = trust();
    assert.equal(result.code, 0, result.stderr);
    assert.equal(args(), '-p 2222 -t ed25519 127.0.0.1');
    assert.equal(readFileSync(known, 'utf8'), `${line}\n`);
    assert.ok(result.stderr.includes(`recorded ${HOST} ${keyFingerprint(line)} in `), result.stderr);
    assert.ok(result.stdout.includes(`INFRA_KNOWN_HOST ${line}\n`), result.stdout);
  });
});

test('trust of an unchanged key says so and writes nothing', { skip }, () => {
  withHost(({ known, present, trust }) => {
    const line = hostKeyLine(HOST);
    const before = [...others(), line, ''].join('\n');
    writeFileSync(known, before);
    present(line);
    const result = trust();
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.stderr.includes(`${HOST} is unchanged (${keyFingerprint(line)})`), result.stderr);
    assert.equal(readFileSync(known, 'utf8'), before);
    assert.equal(existsSync(`${known}.old`), false);
  });
});

test('trust of a changed key warns with both fingerprints and replaces the host line, plain or hashed, and no other', { skip }, () => {
  for (const name of [HOST, hashedName(HOST)]) {
    withHost(({ known, present, trust }) => {
      const old = hostKeyLine(name);
      const rest = others();
      const before = [rest[0], old, ...rest.slice(1), ''].join('\n');
      writeFileSync(known, before);
      const line = hostKeyLine(HOST);
      present(line);
      const result = trust();
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, /warning: the host key of \[127\.0\.0\.1\]:2222 changed from /);
      assert.ok(result.stderr.includes(`changed from ${keyFingerprint(old)} to ${keyFingerprint(line)}`), result.stderr);
      assert.equal(readFileSync(known, 'utf8'), [...rest, line, ''].join('\n'));
      assert.equal(readFileSync(`${known}.old`, 'utf8'), before);
    });
  }
});

test('trust with a fingerprint records or replaces a matching key and writes nothing for another', { skip }, () => {
  withHost(({ known, present, trust }) => {
    const first = hostKeyLine(HOST);
    present(first);
    const missing = trust(keyFingerprint(hostKeyLine(HOST)));
    assert.equal(missing.code, 2);
    assert.ok(missing.stderr.includes(`is ${keyFingerprint(first)}, not `), missing.stderr);
    assert.equal(existsSync(known), false);

    assert.equal(trust(keyFingerprint(first)).code, 0);
    assert.equal(readFileSync(known, 'utf8'), `${first}\n`);

    const second = hostKeyLine(HOST);
    present(second);
    const refused = trust(keyFingerprint(first));
    assert.equal(refused.code, 2);
    assert.ok(refused.stderr.includes(`host key of 127.0.0.1:2222 is ${keyFingerprint(second)}, not ${keyFingerprint(first)}; nothing was recorded`), refused.stderr);
    assert.equal(readFileSync(known, 'utf8'), `${first}\n`);
    assert.equal(refused.stdout, '');

    const replaced = trust(keyFingerprint(second));
    assert.equal(replaced.code, 0, replaced.stderr);
    assert.ok(replaced.stderr.includes(`changed from ${keyFingerprint(first)} to ${keyFingerprint(second)}`), replaced.stderr);
    assert.equal(readFileSync(known, 'utf8'), `${second}\n`);

    const malformed = trust('SHA256:short');
    assert.equal(malformed.code, 2);
    assert.match(malformed.stderr, /fingerprint must be SHA256:<43 characters>/);
  });
});

test('trust stops when the host presents no ed25519 key', { skip }, () => {
  withHost(({ known, present, trust }) => {
    present(undefined);
    const result = trust();
    assert.equal(result.code, 2);
    assert.match(result.stderr, /no ed25519 host key from 127\.0\.0\.1:2222/);
    assert.equal(existsSync(known), false);
  });
});

test('trust of a host recorded only with another key type records the key as a first contact and keeps those lines', { skip }, () => {
  for (const name of [HOST, hashedName(HOST)]) {
    withHost(({ known, present, trust }) => {
      const before = [...others(), hostKeyLine(name, 'ecdsa'), ''].join('\n');
      writeFileSync(known, before);
      const line = hostKeyLine(HOST);
      present(line);
      const result = trust();
      assert.equal(result.code, 0, result.stderr);
      assert.ok(result.stderr.includes(`recorded ${HOST} ${keyFingerprint(line)} in `), result.stderr);
      assert.doesNotMatch(result.stderr, /warning/);
      assert.equal(readFileSync(known, 'utf8'), `${before}${line}\n`);
      assert.equal(existsSync(`${known}.old`), false);
    });
  }
});

test('trust of a changed key names only the previous key of its type and still replaces every line of the host', { skip }, () => {
  withHost(({ known, present, trust }) => {
    const rest = others();
    const old = hostKeyLine(HOST);
    writeFileSync(known, [...rest, hostKeyLine(HOST, 'ecdsa'), old, ''].join('\n'));
    const line = hostKeyLine(HOST);
    present(line);
    const result = trust();
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.stderr.includes(`changed from ${keyFingerprint(old)} to ${keyFingerprint(line)};`), result.stderr);
    assert.equal(readFileSync(known, 'utf8'), [...rest, line, ''].join('\n'));
  });
});

/** The stand-in source's pinned dependency collections, as their directories under ansible_collections/. */
const PINNED = ['example/one', 'example/two'];

/** A path as the runner's bash names it: /c/... in Git Bash, so a colon-separated list splits as on Linux. */
const bashPath = (path: string): string => (isWindows ? posix(path).replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`) : path);
const hash12 = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 12);

/**
 * ansible-galaxy as the runner calls it, `collection install -r <requirements> -p <target> [--no-deps]`: it logs
 * its arguments, creates <target>/ansible_collections, then installs each pinned collection it does not find on its
 * search path - the target, then ANSIBLE_COLLECTIONS_PATH, or Ansible's default paths when that is unset. An entry is
 * a Galaxy name (example.one) or a repository (https://.../example.one.git). STUB_GALAXY_FAILS installs the first
 * collection and fails as an unreachable commit does.
 */
const GALAXY = `#!/bin/sh
echo "install $*" >> "\${0%/*}/galaxy.log"
while [ $# -gt 0 ]; do case $1 in -r) requirements=$2; shift;; -p) target=$2; shift;; esac; shift; done
mkdir -p "$target/ansible_collections"
[ -z "\${STUB_GALAXY_INSTALLS_NOTHING:-}" ] || exit 0
search="$target:\${ANSIBLE_COLLECTIONS_PATH-$HOME/.ansible/collections:/usr/share/ansible/collections}"
for name in $(sed -n 's/^ *- name: *//p' "$requirements" | sed 's,.*/,,; s,\\.git$,,' | tr . /); do
  if [ -n "\${STUB_GALAXY_FAILS:-}" ] && [ -n "\${installed:-}" ]; then
    echo "ERROR! Failed to find the requested version of the collection" >&2
    exit 1
  fi
  installed=1
  found=
  IFS=:
  for root in $search; do [ ! -d "$root/ansible_collections/$name" ] || found=1; done
  unset IFS
  [ -n "$found" ] || mkdir -p "$target/ansible_collections/$name"
done
`;

/** ansible-playbook as a run calls it: it logs ANSIBLE_COLLECTIONS_PATH and fails unless every pinned collection resolves there. */
const PLAYBOOK = `#!/bin/sh
printf '%s\\n' "$ANSIBLE_COLLECTIONS_PATH" >> "\${0%/*}/playbook.log"
for name in ${PINNED.join(' ')}; do
  found=
  IFS=:
  for root in $ANSIBLE_COLLECTIONS_PATH; do [ ! -d "$root/ansible_collections/$name" ] || found=1; done
  unset IFS
  [ -n "$found" ] || { echo "couldn't resolve $name" >&2; exit 1; }
done
`;

interface Collections {
  /** The run's HOME, whose ~/.ansible/collections is one of Ansible's default collection paths. */
  home: string;
  /** The runner's cache of the pinned collections. */
  deps: string;
  /** The ANSIBLE_COLLECTIONS_PATH a run must get: ainova.infra, then the cache, and nothing else. */
  path: string;
  syntax: (env?: Record<string, string>) => Trust;
  installs: () => number;
  /** The arguments of each ansible-galaxy call. */
  galaxyCalls: () => string[];
  runs: () => string[];
}

/**
 * A stand-in source checkout pinning two collections, and a cache whose virtualenv is complete with the stubs above:
 * the runner's syntax mode runs against them, so nothing is downloaded and no host is reached. The pins name each
 * collection's repository at a commit, as collection/requirements.yml does; `galaxy` pins them by Galaxy version, as
 * a source locked before that did.
 */
function withCollections(run: (collections: Collections) => void, format: 'git' | 'galaxy' = 'git'): void {
  const dir = mkdtempSync(join(tmpdir(), 'infra-runner-'));
  const source = join(dir, 'source');
  mkdirSync(join(source, 'collection'), { recursive: true });
  const requirements = '# stand-in toolchain\n';
  const entry = (name: string): string =>
    format === 'git'
      ? `  # ${name.replace('/', '.')} 1.0.0\n  - name: https://example.invalid/${name.replace('/', '.')}.git\n    type: git\n    version: ${'a'.repeat(40)}\n`
      : `  - name: ${name.replace('/', '.')}\n    version: 1.0.0\n`;
  const pins = `---\ncollections:\n${PINNED.map(entry).join('')}`;
  writeFileSync(join(source, 'collection', 'galaxy.yml'), 'namespace: ainova\nname: infra\n');
  writeFileSync(join(source, 'collection', 'requirements.txt'), requirements);
  writeFileSync(join(source, 'collection', 'requirements.yml'), pins);
  const cache = join(dir, 'cache');
  const venv = join(cache, `venv-${hash12(requirements)}`);
  mkdirSync(join(venv, 'bin'), { recursive: true });
  writeFileSync(join(venv, '.complete'), '');
  writeFileSync(join(venv, 'bin', 'ansible-galaxy'), GALAXY, { mode: 0o755 });
  writeFileSync(join(venv, 'bin', 'ansible-playbook'), PLAYBOOK, { mode: 0o755 });
  const bundle = join(dir, 'bundle');
  mkdirSync(bundle);
  writeFileSync(join(bundle, 'site.yml'), '---\n');
  writeFileSync(join(bundle, 'project-playbooks.txt'), '');
  mkdirSync(join(dir, 'ansible'));
  const home = join(dir, 'home');
  mkdirSync(home);
  const collections = `${bashPath(cache)}/collections`;
  const lines = (file: string): string[] => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
  try {
    run({
      home,
      deps: join(cache, 'collections', `deps-${hash12(pins)}`),
      path: `${collections}/ainova-dev-${hash12(bashPath(source))}:${collections}/deps-${hash12(pins)}`,
      syntax: (extra = {}) => {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: bashPath(home),
          INFRA_NO_BROWSER: '1',
          INFRA_MODE: 'syntax',
          INFRA_CACHE: bashPath(cache),
          INFRA_SOURCE_DIR: bashPath(source),
          INFRA_BUNDLE: bashPath(bundle),
          INFRA_ANSIBLE_DIR: bashPath(join(dir, 'ansible')),
          ...extra,
        };
        delete env.ANSIBLE_COLLECTIONS_PATH;
        const result = spawnSync('bash', [posix(RUNNER)], { encoding: 'utf8', env });
        return { code: result.status, stdout: result.stdout, stderr: result.stderr };
      },
      installs: () => lines(join(venv, 'bin', 'galaxy.log')).length,
      galaxyCalls: () => lines(join(venv, 'bin', 'galaxy.log')),
      runs: () => lines(join(venv, 'bin', 'playbook.log')),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the runner installs the pinned collections into its cache once, even when Ansible's default paths hold them, and runs against the cache alone", { skip }, () => {
  for (const preinstalled of [true, false]) {
    withCollections(({ home, deps, path, syntax, installs, runs }) => {
      if (preinstalled) for (const name of PINNED) mkdirSync(join(home, '.ansible', 'collections', 'ansible_collections', name), { recursive: true });
      const first = syntax();
      assert.equal(first.code, 0, first.stderr);
      assert.ok(first.stderr.includes('installing the pinned collections into '), first.stderr);
      const second = syntax();
      assert.equal(second.code, 0, second.stderr);
      assert.equal(installs(), 1, 'the second run installed the collections again');
      for (const name of PINNED) assert.ok(existsSync(join(deps, 'ansible_collections', name)), `${name} is not in the cache`);
      assert.deepEqual(runs(), [path, path]);
    });
  }
});

test('the runner installs the collections again into a cache an earlier version left without them', { skip }, () => {
  withCollections(({ home, deps, syntax, installs }) => {
    for (const name of PINNED) mkdirSync(join(home, '.ansible', 'collections', 'ansible_collections', name), { recursive: true });
    mkdirSync(join(deps, 'ansible_collections'), { recursive: true });
    const result = syntax();
    assert.equal(result.code, 0, result.stderr);
    assert.equal(installs(), 1);
    for (const name of PINNED) assert.ok(existsSync(join(deps, 'ansible_collections', name)), `${name} is not in the cache`);
  });
});

test('the runner stops before any run, and keeps no cache, when ansible-galaxy installs no collection', { skip }, () => {
  withCollections(({ deps, syntax, runs }) => {
    const result = syntax({ STUB_GALAXY_INSTALLS_NOTHING: '1' });
    assert.equal(result.code, 2);
    assert.match(result.stderr, /ansible-galaxy installed no collections into .*\.partial/);
    assert.equal(existsSync(deps), false);
    assert.equal(existsSync(`${deps}.partial`), false);
    assert.deepEqual(runs(), []);
  });
});

test('the runner installs collections pinned by commit with --no-deps, so it never asks the Galaxy catalog', { skip }, () => {
  withCollections(({ syntax, galaxyCalls }) => {
    const result = syntax();
    assert.equal(result.code, 0, result.stderr);
    assert.equal(galaxyCalls().length, 1);
    assert.match(galaxyCalls()[0]!, / --no-deps$/);
  });
});

// A project whose infra.lock pins a release from before the commit pins: its requirements.yml names Galaxy versions.
test('the runner resolves dependencies as before for a source that pins collections by Galaxy version', { skip }, () => {
  withCollections(({ deps, path, syntax, galaxyCalls, runs }) => {
    const result = syntax();
    assert.equal(result.code, 0, result.stderr);
    assert.equal(galaxyCalls().length, 1);
    assert.doesNotMatch(galaxyCalls()[0]!, /--no-deps/);
    for (const name of PINNED) assert.ok(existsSync(join(deps, 'ansible_collections', name)), `${name} is not in the cache`);
    assert.deepEqual(runs(), [path]);
  }, 'galaxy');
});

test('the runner stops before any run, keeps no cache, and installs again next time, when a pinned commit cannot be installed', { skip }, () => {
  for (const format of ['git', 'galaxy'] as const) {
    withCollections(({ deps, path, syntax, installs, runs }) => {
      const failed = syntax({ STUB_GALAXY_FAILS: '1' });
      assert.equal(failed.code, 2);
      assert.match(failed.stderr, /ansible-galaxy could not install the collections of .*requirements\.yml; nothing was cached/);
      assert.equal(failed.stderr.includes('Galaxy catalog'), format === 'galaxy', failed.stderr);
      assert.equal(existsSync(deps), false);
      assert.equal(existsSync(`${deps}.partial`), false);
      assert.deepEqual(runs(), []);
      const next = syntax();
      assert.equal(next.code, 0, next.stderr);
      assert.equal(installs(), 2);
      assert.deepEqual(runs(), [path]);
    }, format);
  }
});

test('on Windows wsl.exe inherits a terminal but gets its own pipe for any other stdout or stderr', () => {
  const terminal = { stdout: true, stderr: true };
  const piped = { stdout: false, stderr: false };
  assert.deepEqual(runnerStdio(true, false, terminal), ['inherit', 'inherit', 'inherit']);
  // Output piped from Git Bash (infra trust <host> | tail): handing wsl.exe those streams makes Node exit mid-run.
  assert.deepEqual(runnerStdio(true, false, piped), ['inherit', 'pipe', 'pipe']);
  assert.deepEqual(runnerStdio(true, true, piped), ['inherit', 'pipe', 'pipe']);
  assert.deepEqual(runnerStdio(true, true, terminal), ['inherit', 'pipe', 'inherit']);
  assert.deepEqual(runnerStdio(true, false, { stdout: true, stderr: false }), ['inherit', 'inherit', 'pipe']);
});

test('on Linux the runner inherits stdout and stderr, piped or not, and stdout is a pipe only when captured', () => {
  const piped = { stdout: false, stderr: false };
  assert.deepEqual(runnerStdio(false, false, piped), ['inherit', 'inherit', 'inherit']);
  assert.deepEqual(runnerStdio(false, true, piped), ['inherit', 'pipe', 'inherit']);
});

// What makes a piped run on Windows complete: the runner's own pipes reach this process's streams, on any OS.
test("the runner's piped stdout and stderr are copied through, and a captured stdout is collected instead", async () => {
  const run = async (capture: boolean) => {
    const child = spawn(process.execPath, ['-e', "process.stdout.write('out-line'); process.stderr.write('err-line')"], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = new PassThrough();
    const err = new PassThrough();
    let outText = '';
    let errText = '';
    out.on('data', (chunk: Buffer) => (outText += chunk.toString()));
    err.on('data', (chunk: Buffer) => (errText += chunk.toString()));
    const captured = relayRunnerOutput(child, capture, out, err);
    await new Promise((done) => child.on('close', done));
    await new Promise((done) => setImmediate(done));
    return { outText, errText, captured: captured(), outOpen: out.writable, errOpen: err.writable };
  };
  assert.deepEqual(await run(false), { outText: 'out-line', errText: 'err-line', captured: '', outOpen: true, errOpen: true });
  assert.deepEqual(await run(true), { outText: '', errText: 'err-line', captured: 'out-line', outOpen: true, errOpen: true });
});

// A reader that closed early (`infra apply <host> --yes | head`) must not end the CLI mid-run: the runner still finishes.
test("a destination that fails stops the copy, and the runner's remaining output is drained to the end", async () => {
  const child = spawn(
    process.execPath,
    ['-e', "for (let i = 0; i < 2000; i++) { process.stdout.write('line ' + i + '\\n'); process.stderr.write('e' + i + '\\n'); }"],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const closedReader = () =>
    new Writable({
      write(_chunk, _encoding, done) {
        done(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      },
    });
  const out = closedReader();
  const err = closedReader();
  relayRunnerOutput(child, false, out, err);
  const code = await new Promise((done) => child.on('close', done));
  assert.equal(code, 0);
  assert.equal(out.listenerCount('error'), 0);
  assert.equal(err.listenerCount('error'), 0);
});
