import assert from 'node:assert/strict';
import { spawnSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { test } from 'node:test';
import { codingAccountsOf } from './accounts.ts';
import { browserRefusal, connect, posixQuote, processes, remoteCommand, remoteScript, resolveReach, sshConfigBlock } from './connect.ts';
import { loadProject } from './manifest.ts';
import { fixtureProject, MANIFEST_TEXT, withTerminal } from './test-support.ts';

test('a coding account runs in its own login shell; another account through the admin with sudo', () => {
  assert.equal(remoteCommand('cd ~/work && exec herdr'), "bash -lc 'cd ~/work && exec herdr'");
  assert.equal(remoteCommand('cd ~/work && exec herdr', 'viewer'), "sudo -n -iu viewer -- bash -c 'cd ~/work && exec herdr'");
});

test('the coding accounts of a host: host_base_coding_accounts, else dev_workstation_accounts, host over group', () => {
  const fixture = fixtureProject({
    'ansible/group_vars/all.yml': 'host_base_admin_user: admin\ndev_workstation_accounts: [{ name: shared }]\n',
    'ansible/host_vars/demo-staging-01.yml': 'host_base_coding_accounts: [{ name: ops }]\ndev_workstation_accounts: [{ name: dev }]\n',
  });
  const layered = fixtureProject({
    'ansible/host_vars/demo-dev-01.yml': null,
    'ansible/host_vars/demo-dev-01/main.yml': 'dev_workstation_accounts: [{ name: split }]\n',
  });
  try {
    const project = loadProject(fixture.root);
    assert.deepEqual([...codingAccountsOf(project, 'demo-dev-01')], ['coder', 'other']);
    assert.deepEqual([...codingAccountsOf(project, 'demo-staging-01')], ['ops']);
    assert.deepEqual([...codingAccountsOf(loadProject(layered.root), 'demo-dev-01')], ['split']);
  } finally {
    fixture.cleanup();
    layered.cleanup();
  }
});

test('a coding account logs in as itself for every action; another account through the admin', async () => {
  const fixture = fixtureProject();
  try {
    const project = loadProject(fixture.root);
    const targets = [...project.manifest.connect, { name: 'ops', host: 'demo-dev-01', account: 'viewer', ui: [] }];
    for (const target of targets) {
      const coding = target.account !== 'viewer';
      for (const action of ['connect', 'shell', 'repos', 'check'] as const) {
        const seen: string[][] = [];
        const original = processes.ssh;
        processes.ssh = (args) => {
          seen.push(args);
          const child = new EventEmitter() as ChildProcess;
          setTimeout(() => child.emit('close', 0), 0);
          return child;
        };
        try {
          assert.equal(await connect(project, target, action, {}), 0);
        } finally {
          processes.ssh = original;
        }
        const args = seen[0]!;
        if (coding) {
          assert.ok(args.includes(`${target.account}@10.0.0.5`), args.join(' '));
          assert.ok(!args.some((arg) => /sudo|admin@/.test(arg)), args.join(' '));
        } else {
          assert.ok(args.includes('admin@10.0.0.5'), args.join(' '));
          assert.match(args.at(-1)!, /^sudo -n -iu viewer -- /);
        }
      }
    }
  } finally {
    fixture.cleanup();
  }
});

test('remote scripts carry no $name a login shell would expand first', () => {
  for (const action of ['connect', 'shell', 'files', 'git', 'agents', 'repos', 'updates', 'check'] as const) {
    assert.doesNotMatch(remoteScript(action, 'coder'), /\$[A-Za-z_]/, action);
  }
});

const bash = spawnSync('bash', ['-c', 'true']).status === 0;

test('quoting survives a real POSIX shell', { skip: !bash && 'no bash' }, () => {
  for (const text of ["it's", "a 'b' c", '$(id) `x` "q"', "find -printf '%h\\n'"]) {
    const result = spawnSync('bash', ['-c', `printf %s ${posixQuote(text)}`], { encoding: 'utf8' });
    assert.equal(result.stdout, text);
  }
  const repos = spawnSync('bash', ['-n', '-c', remoteScript('repos', 'coder')]);
  assert.equal(repos.status, 0);
  const check = spawnSync('bash', ['-n', '-c', remoteScript('check', 'coder')]);
  assert.equal(check.status, 0);
});

test('the managed SSH block is placed first, replaced in place and never duplicates a foreign alias', () => {
  const first = sshConfigBlock('Host other\n    User x\n', 'infra-demo-demo1', ['HostName 10.0.0.5', 'User coder']);
  assert.ok(first.startsWith('# BEGIN infra infra-demo-demo1\nHost infra-demo-demo1\n    HostName 10.0.0.5\n'));
  assert.ok(first.includes('Host *\n# END infra infra-demo-demo1\nHost other'));
  const second = sshConfigBlock(first, 'infra-demo-demo1', ['HostName 10.0.0.6', 'User coder']);
  assert.equal(second.match(/# BEGIN infra/g)?.length, 1);
  assert.ok(second.includes('HostName 10.0.0.6') && !second.includes('HostName 10.0.0.5'));
  assert.throws(() => sshConfigBlock('Host infra-demo-demo1\n', 'infra-demo-demo1', []), /outside the managed block/);
  assert.throws(() => sshConfigBlock('# BEGIN infra infra-demo-demo1\n', 'infra-demo-demo1', []), /malformed/);
});

test('reach: address and port from the env file, the admin from group_vars when the env names none', () => {
  const fixture = fixtureProject({ '.env': 'INFRA_DEMO_DEV_01_ADDRESS=10.0.0.5\nINFRA_SSH_IDENTITY_FILE=/home/op/.ssh/id\n' });
  try {
    const reach = resolveReach(loadProject(fixture.root), 'demo-dev-01');
    assert.equal(reach.address, '10.0.0.5');
    assert.equal(reach.port, 22);
    assert.equal(reach.admin, 'admin');
    assert.ok(reach.identity?.endsWith('id'));
    assert.throws(() => resolveReach(loadProject(fixture.root), 'demo-staging-01'), /has no address/);
  } finally {
    fixture.cleanup();
  }
});

/** A free loopback port: listened on once by the system's choice, then released. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

async function listen(port: number): Promise<Server> {
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  return server;
}

/** A project whose target demo2 and demo3 (a host without an address) declare UIs. */
function uiProject(port: number, statusPort = 1) {
  return fixtureProject({
    'infra.yaml': MANIFEST_TEXT.replace(
      '  demo2: { host: demo-dev-01, account: other }\n',
      `  demo2: { host: demo-dev-01, account: other, ui: { app: ${port}, docs: 2 }, command: ops }\n  demo3: { host: demo-staging-01, account: viewer, ui: { status: ${statusPort} } }\n`,
    ),
  });
}

/** Runs with ssh and the browser recorded instead of started, stdout and stderr captured, at a terminal unless `at` says not. */
async function withProcesses<T>(
  run: (seen: { ssh: string[][]; browser: string[]; out: string; err: string }) => Promise<T>,
  at: { terminal: boolean; noBrowser?: string } = { terminal: true },
): Promise<T> {
  const seen = { ssh: [] as string[][], browser: [] as string[], out: '', err: '' };
  const original = { ...processes };
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  processes.browser = (url) => void seen.browser.push(url);
  // The CLI writes text; the test runner's own frames to its parent pass through.
  process.stdout.write = ((chunk: unknown, ...rest: never[]) =>
    typeof chunk === 'string' ? ((seen.out += chunk), true) : write(chunk as Uint8Array, ...rest)) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown, ...rest: never[]) => {
    if (typeof chunk === 'string') seen.err += chunk;
    return writeErr(chunk as Uint8Array, ...rest);
  }) as typeof process.stderr.write;
  try {
    return await withTerminal(at.terminal, at.noBrowser, () => run(seen));
  } finally {
    Object.assign(processes, original);
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
}

test('ui lists the target UIs with their local URLs, and names them when one is unknown', async () => {
  const fixture = uiProject(5380);
  try {
    const project = loadProject(fixture.root);
    const target = project.manifest.connect.find((item) => item.name === 'demo2')!;
    await withProcesses(async (seen) => {
      assert.equal(await connect(project, target, 'ui', {}), 0);
      assert.equal(seen.out, 'app   http://127.0.0.1:5380/\ndocs  http://127.0.0.1:2/\n');
    });
    await assert.rejects(connect(project, target, 'ui', { ui: 'nosuch' }), /no UI 'nosuch' on demo2 \(UIs: app, docs\)/);
    await assert.rejects(connect(project, project.manifest.connect[0]!, 'ui', {}), /connect\.demo1 declares no ui/);
    await assert.rejects(connect(project, target, 'ui', { port: 1 }), /port arguments belong to the web action/);
  } finally {
    fixture.cleanup();
  }
});

test('a UI whose local port already listens only opens the browser, without the operator env', async () => {
  const port = await freePort();
  const server = await listen(port);
  const fixture = uiProject(5380, port);
  try {
    const project = loadProject(fixture.root);
    await withProcesses(async (seen) => {
      processes.ssh = () => assert.fail('no tunnel when the port listens');
      // demo3's host has no address in the env file: reading it would fail.
      assert.equal(await connect(project, project.manifest.connect.find((item) => item.name === 'demo3')!, 'ui', { ui: 'status' }), 0);
      assert.deepEqual(seen.browser, [`http://127.0.0.1:${port}/`]);
      assert.equal(seen.out, `http://127.0.0.1:${port}/\n`);
    });
  } finally {
    server.close();
    fixture.cleanup();
  }
});

test('a UI opens the tunnel of the web action and the browser once the local port listens', async () => {
  const port = await freePort();
  const fixture = uiProject(port);
  try {
    const project = loadProject(fixture.root);
    const target = project.manifest.connect.find((item) => item.name === 'demo2')!;
    await withProcesses(async (seen) => {
      let forward: Server | undefined;
      processes.ssh = (args) => {
        seen.ssh.push(args);
        const child = new EventEmitter() as ChildProcess;
        // The tunnel listens a moment later and closes once the browser has the URL.
        setTimeout(async () => {
          assert.deepEqual(seen.browser, []);
          forward = await listen(port);
          const wait = setInterval(() => {
            if (seen.browser.length === 0) return;
            clearInterval(wait);
            forward!.close();
            child.emit('close', 0);
          }, 50);
        }, 400);
        return child;
      };
      assert.equal(await connect(project, target, 'ui', { ui: 'app' }), 0);
      assert.deepEqual(seen.browser, [`http://127.0.0.1:${port}/`]);
      const args = seen.ssh[0]!;
      assert.deepEqual(args.slice(0, 6), ['-N', '-T', '-o', 'ExitOnForwardFailure=yes', '-L', `127.0.0.1:${port}:127.0.0.1:${port}`]);
      assert.ok(args.includes('StrictHostKeyChecking=yes') && args.includes('BatchMode=yes'), args.join(' '));
      assert.deepEqual(args.slice(-1), ['other@10.0.0.5']);
      assert.equal(args[args.indexOf('-p') + 1], '2222');
    });
    // A tunnel that ends before it listens returns ssh's code and opens nothing.
    await withProcesses(async (seen) => {
      processes.ssh = () => {
        const child = new EventEmitter() as ChildProcess;
        setTimeout(() => child.emit('close', 1), 100);
        return child;
      };
      assert.equal(await connect(project, target, 'ui', { ui: 'app' }), 1);
      assert.deepEqual(seen.browser, []);
    });
  } finally {
    fixture.cleanup();
  }
});

test('a browser may open only at a terminal with INFRA_NO_BROWSER unset or empty', () => {
  assert.equal(browserRefusal({}, true), undefined);
  assert.equal(browserRefusal({ INFRA_NO_BROWSER: '' }, true), undefined);
  assert.equal(browserRefusal({}, false), 'the output is not a terminal');
  assert.equal(browserRefusal({ INFRA_NO_BROWSER: '1' }, true), 'INFRA_NO_BROWSER is set');
  assert.equal(browserRefusal({ INFRA_NO_BROWSER: '1' }, false), 'INFRA_NO_BROWSER is set');
});

for (const { when, at, reason } of [
  { when: 'without a terminal', at: { terminal: false }, reason: 'the output is not a terminal' },
  { when: 'with INFRA_NO_BROWSER=1 at a terminal', at: { terminal: true, noBrowser: '1' }, reason: 'INFRA_NO_BROWSER is set' },
]) {
  test(`${when} a UI prints its URL, states why, and never starts the browser`, async () => {
    const port = await freePort();
    const server = await listen(port);
    const fixture = uiProject(5380, port);
    try {
      const project = loadProject(fixture.root);
      await withProcesses(async (seen) => {
        processes.ssh = () => assert.fail('no tunnel when the port listens');
        assert.equal(await connect(project, project.manifest.connect.find((item) => item.name === 'demo3')!, 'ui', { ui: 'status' }), 0);
        assert.deepEqual(seen.browser, []);
        assert.equal(seen.out, `http://127.0.0.1:${port}/\n`);
        assert.ok(seen.err.includes(`infra: no browser opened because ${reason}\n`), seen.err);
      }, at);
    } finally {
      server.close();
      fixture.cleanup();
    }
  });
}

test('without a terminal a UI tunnel still starts and stays until it closes; its URL is printed, not opened', async () => {
  const port = await freePort();
  const fixture = uiProject(port);
  try {
    const project = loadProject(fixture.root);
    const target = project.manifest.connect.find((item) => item.name === 'demo2')!;
    await withProcesses(
      async (seen) => {
        processes.ssh = (args) => {
          seen.ssh.push(args);
          const child = new EventEmitter() as ChildProcess;
          // The tunnel listens a moment later and closes once the URL is printed.
          setTimeout(async () => {
            const forward = await listen(port);
            const wait = setInterval(() => {
              if (!seen.out) return;
              clearInterval(wait);
              forward.close();
              child.emit('close', 0);
            }, 50);
          }, 100);
          return child;
        };
        assert.equal(await connect(project, target, 'ui', { ui: 'app' }), 0);
        assert.equal(seen.ssh.length, 1);
        assert.deepEqual(seen.browser, []);
        assert.equal(seen.out, `http://127.0.0.1:${port}/\n`);
        assert.match(seen.err, /no browser opened because the output is not a terminal/);
      },
      { terminal: false },
    );
  } finally {
    fixture.cleanup();
  }
});
