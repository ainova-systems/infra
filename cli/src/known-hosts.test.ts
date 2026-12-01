import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FINGERPRINT, keyFingerprint, recordKnownHost } from './known-hosts.ts';
import { hashedName, hostKeyLine } from './test-support.ts';

// The workstation's known_hosts on Windows, which the CLI writes itself; the runner's side is runner.test.ts.
const HOST = '[127.0.0.1]:2222';

function scratch<T>(run: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'infra-known-hosts-'));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Lines of other hosts, a comment, a blank line and a marker, none of which a trust of HOST may touch. */
function others(): string[] {
  return [
    hostKeyLine('other.example'),
    hostKeyLine('127.0.0.1'),
    hostKeyLine('[127.0.0.1]:2200'),
    '# kept as written',
    '',
    `@cert-authority *.example ${hostKeyLine('x').split(' ').slice(1).join(' ')}`,
  ];
}

test('a fingerprint reads as ssh-keygen -l prints it', () => {
  // An ed25519 blob of 32 zero bytes, no one's key; ssh-keygen -lf prints this fingerprint for it.
  const line = '[127.0.0.1]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  assert.equal(keyFingerprint(line), 'SHA256:kmYcvdi2GkPeWxB6XLjrZB8JHsy2Hm8luHMFp9GMvqk');
  assert.match(keyFingerprint(hostKeyLine(HOST)), FINGERPRINT);
});

test('first trust records the host, creating the file and its directory, and keeps a last line without a newline whole', () => {
  scratch((dir) => {
    const line = hostKeyLine(HOST);
    const file = join(dir, '.ssh', 'known_hosts');
    assert.deepEqual(recordKnownHost(file, line), { state: 'recorded' });
    assert.equal(readFileSync(file, 'utf8'), `${line}\n`);

    const open = join(dir, 'open');
    const other = hostKeyLine('other.example');
    writeFileSync(open, other);
    assert.deepEqual(recordKnownHost(open, line), { state: 'recorded' });
    assert.equal(readFileSync(open, 'utf8'), `${other}\n${line}\n`);
  });
});

test('an unchanged key writes nothing, also beside another key type of the host', () => {
  scratch((dir) => {
    const line = hostKeyLine(HOST);
    const file = join(dir, 'known_hosts');
    const before = [...others(), `${HOST} ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ`, line, ''].join('\n');
    writeFileSync(file, before);
    assert.deepEqual(recordKnownHost(file, line), { state: 'unchanged' });
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(existsSync(`${file}.old`), false);
  });
});

test('a changed key replaces every line of the host, plain, listed or hashed, and keeps every other line', () => {
  for (const [form, name] of [['plain', HOST], ['listed', `${HOST},alias.example`], ['hashed', hashedName(HOST)]] as const) {
    for (const newline of ['\n', '\r\n']) {
      scratch((dir) => {
        const file = join(dir, 'known_hosts');
        const old = hostKeyLine(name);
        const rest = others();
        const before = [rest[0], old, ...rest.slice(1), ''].join(newline);
        writeFileSync(file, before);
        const presented = hostKeyLine(HOST);
        const label = `${form} ${JSON.stringify(newline)}`;
        assert.deepEqual(recordKnownHost(file, presented), { state: 'replaced', previous: [keyFingerprint(old)] }, label);
        assert.equal(readFileSync(file, 'utf8'), [...rest, presented, ''].join(newline), label);
        assert.equal(readFileSync(`${file}.old`, 'utf8'), before, label);
      });
    }
  }
});

test('a host recorded only with another key type gets this key as a first contact, and those lines stay', () => {
  for (const name of [HOST, hashedName(HOST)]) {
    scratch((dir) => {
      const file = join(dir, 'known_hosts');
      const before = [...others(), hostKeyLine(name, 'ecdsa'), ''].join('\n');
      writeFileSync(file, before);
      const line = hostKeyLine(HOST);
      assert.deepEqual(recordKnownHost(file, line), { state: 'recorded' }, name);
      assert.equal(readFileSync(file, 'utf8'), `${before}${line}\n`, name);
      assert.equal(existsSync(`${file}.old`), false, name);
    });
  }
});

test('a changed key names only the previous key of its type and still replaces every line of the host', () => {
  scratch((dir) => {
    const file = join(dir, 'known_hosts');
    const rest = others();
    const old = hostKeyLine(HOST);
    writeFileSync(file, [...rest, hostKeyLine(HOST, 'ecdsa'), old, ''].join('\n'));
    const presented = hostKeyLine(HOST);
    assert.deepEqual(recordKnownHost(file, presented), { state: 'replaced', previous: [keyFingerprint(old)] });
    assert.equal(readFileSync(file, 'utf8'), [...rest, presented, ''].join('\n'));
  });
});
