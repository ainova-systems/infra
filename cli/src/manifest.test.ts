import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { loadProject, parseManifest, qualifyRole } from './manifest.ts';
import { fixtureProject, MANIFEST_TEXT } from './test-support.ts';

const base = () => parse(MANIFEST_TEXT) as Record<string, unknown>;

test('reads a manifest with class defaults, groups, hooks, secrets and targets', () => {
  const manifest = parseManifest(base());
  assert.equal(manifest.project, 'demo');
  assert.equal(manifest.ansible, 'ansible');
  assert.deepEqual(manifest.env, { file: '.env', example: '.env.example', values: ['BACKUP_ENDPOINT'] });
  const staging = manifest.hosts.find((host) => host.id === 'demo-staging-01')!;
  assert.deepEqual(staging.roles, ['host_base', 'container_engine', 'compose_host']);
  assert.deepEqual(staging.groups, ['backups']);
  assert.deepEqual(staging.secrets, [
    { name: 'DEMO_TOKEN', runs: ['check', 'plan', 'apply', 'run'] },
    { name: 'DEMO_BACKUP_KEY', runs: ['check'] },
  ]);
  assert.equal(staging.observed, 'ansible/observed/demo-staging-01.md');
  const dev = manifest.hosts.find((host) => host.id === 'demo-dev-01')!;
  assert.deepEqual(dev.before[0], { role: 'local_gateway', tasksFrom: 'preflight', tags: ['always'] });
  assert.deepEqual(dev.before[1]!.tags, ['local_gateway', 'container_engine']);
  assert.deepEqual(manifest.connect, [
    { name: 'demo1', host: 'demo-dev-01', account: 'coder', ui: [] },
    { name: 'demo2', host: 'demo-dev-01', account: 'other', ui: [] },
  ]);
});

test('a leftover direct key still parses and is marked for infra validate', () => {
  const raw = base();
  Object.assign((raw.connect as Record<string, Record<string, unknown>>).demo1!, { direct: true });
  Object.assign((raw.connect as Record<string, Record<string, unknown>>).demo2!, { direct: false });
  const manifest = parseManifest(raw);
  assert.deepEqual(manifest.connect.map((target) => target.leftoverDirect), [true, true]);
  Object.assign((raw.connect as Record<string, Record<string, unknown>>).demo1!, { direct: 'yes' });
  assert.throws(() => parseManifest(raw), /connect\.demo1\.direct: must be true or false/);
});

type Targets = Record<string, Record<string, unknown>>;

test('a connect target names its loopback UIs and the command that opens them', () => {
  const raw = base();
  Object.assign((raw.connect as Targets).demo2!, { ui: { gatus: 5380, app: 5080 }, command: 'ops' });
  (raw.connect as Targets).demo3 = { host: 'demo-staging-01', account: 'viewer', ui: { status: 5390 } };
  const manifest = parseManifest(raw);
  assert.deepEqual(manifest.connect[1], {
    name: 'demo2',
    host: 'demo-dev-01',
    account: 'other',
    ui: [
      { name: 'gatus', port: 5380 },
      { name: 'app', port: 5080 },
    ],
    command: 'ops',
  });
  assert.deepEqual(manifest.connect[2]!.ui, [{ name: 'status', port: 5390 }]);
  assert.equal('command' in manifest.connect[2]!, false);
});

test('a UI port is a port, and the refusal names the entry', () => {
  for (const port of ['abc', 70000, 0, 53.5, '5380']) {
    const raw = base();
    (raw.connect as Targets).demo2!.ui = { gatus: 5380, app: port };
    assert.throws(() => parseManifest(raw), (error: Error) => error.message.includes(`connect.demo2.ui.app: ${JSON.stringify(port)} is not a port (1-65535)`), String(port));
  }
  const raw = base();
  (raw.connect as Targets).demo2!.ui = { Gatus: 5380 };
  assert.throws(() => parseManifest(raw), /connect\.demo2\.ui\.Gatus: UI names are lowercase kebab-case/);
});

test('a project command is a free name of a target with UIs, used once, and a local port reaches one host', () => {
  const raw = base();
  const targets = raw.connect as Targets;
  Object.assign(targets.demo1!, { ui: { app: 5080 }, command: 'dev' });
  Object.assign(targets.demo2!, { command: 'ops' });
  targets.demo3 = { host: 'demo-staging-01', account: 'viewer', ui: { app: 5080 }, command: 'Bad' };
  targets.demo4 = { host: 'demo-dev-01', account: 'viewer', ui: { same: 5080 }, command: 'ops' };
  assert.throws(
    () => parseManifest(raw),
    (error: Error) =>
      /connect\.demo1\.command: 'dev' is reserved \(dev, ui, infra\)/.test(error.message) &&
      /connect\.demo2\.command: names the command of the UIs, but the target declares no ui/.test(error.message) &&
      /connect\.demo3\.command: 'Bad' does not match/.test(error.message) &&
      /connect\.demo3\.ui\.app: port 5080 is also connect\.demo1\.ui\.app on demo-dev-01; a local port reaches one host/.test(error.message) &&
      /connect\.demo4\.command: 'ops' is also the command of connect\.demo2/.test(error.message) &&
      !/demo4\.ui/.test(error.message),
  );
});

test('collects every problem before failing', () => {
  const raw = base();
  raw.extra = 1;
  (raw.hosts as Record<string, Record<string, unknown>>)['demo-dev-01']!.class = 'qa';
  (raw.hosts as Record<string, Record<string, unknown>>)['Bad_Id'] = { class: 'dev', status: 'active', roles: ['x'] };
  (raw.connect as Record<string, Record<string, unknown>>).demo1!.host = 'missing-01';
  assert.throws(
    () => parseManifest(raw),
    (error: Error) =>
      /unknown key 'extra'/.test(error.message) &&
      /hosts\.demo-dev-01\.class: must be one of/.test(error.message) &&
      /hosts\.Bad_Id: host ids are lowercase kebab-case/.test(error.message) &&
      /'missing-01' is not a declared host/.test(error.message),
  );
});

test('refuses another contract and names the remedy', () => {
  assert.throws(() => parseManifest({ ...base(), contract: 2 }), /upgrade the CLI/);
  assert.throws(() => parseManifest({ ...base(), contract: undefined }), /set contract: 1/);
});

test('a host without roles and without class roles is refused', () => {
  const raw = base();
  (raw.hosts as Record<string, Record<string, unknown>>)['demo-dev-01']!.roles = [];
  assert.throws(() => parseManifest(raw), /lists no role/);
});

test('a class is never also a group, and a value never listed twice', () => {
  const raw = base();
  (raw.hosts as Record<string, Record<string, unknown>>)['demo-staging-01']!.groups = ['dev'];
  (raw.hosts as Record<string, Record<string, unknown>>)['demo-dev-01']!.roles = ['host_base', 'host_base'];
  assert.throws(() => parseManifest(raw), (error: Error) => /is a class, not a group/.test(error.message) && /lists a value twice/.test(error.message));
});

test('project roles win over collection roles; qualified names pass', () => {
  const fixture = fixtureProject();
  try {
    const project = loadProject(fixture.root);
    assert.equal(qualifyRole(project, 'local_gateway'), 'local_gateway');
    assert.equal(qualifyRole(project, 'host_base'), 'ainova.infra.host_base');
    assert.equal(qualifyRole(project, 'other.coll.role'), 'other.coll.role');
  } finally {
    fixture.cleanup();
  }
});
