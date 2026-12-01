import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { keyFingerprint } from './known-hosts.ts';
import { RUNNER } from './runner.ts';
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
