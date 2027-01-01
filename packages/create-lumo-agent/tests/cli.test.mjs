import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const template = fileURLToPath(new URL('../templates/nextjs-agent', import.meta.url));

/** Runs the CLI with a project name. It then asks nothing: standard input is closed at once. */
function scaffold(cwd, name) {
  return new Promise((done, fail) => {
    const run = spawn(process.execPath, [cli, name, '--no-install'], { cwd });
    run.stdin.end();
    const timer = setTimeout(() => run.kill(), 20_000);
    let out = '';
    run.stdout.on('data', (data) => (out += data));
    run.stderr.on('data', (data) => (out += data));
    run.on('error', fail);
    run.on('close', (code) => {
      clearTimeout(timer);
      done({ code, out });
    });
  });
}

const walk = (dir, prefix = '') =>
  readdirSync(join(dir, prefix)).flatMap((f) => (statSync(join(dir, prefix, f)).isDirectory() ? walk(dir, join(prefix, f)) : [join(prefix, f)]));

test('the CLI asks nothing but the name, and writes the template as it is', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'create-lumo-agent-'));
  try {
    const { code, out } = await scaffold(cwd, 'invoice-desk');
    assert.equal(code, 0, out);
    const project = join(cwd, 'invoice-desk');

    // Every file of the template, and no other. Only `gitignore` gets its real name.
    assert.deepEqual(walk(project).sort(), walk(template).map((file) => (file === 'gitignore' ? '.gitignore' : file)).sort());
    for (const file of walk(template)) {
      if (file === 'package.json') continue;
      assert.equal(readFileSync(join(project, file === 'gitignore' ? '.gitignore' : file), 'utf8'), readFileSync(join(template, file), 'utf8'), file);
    }

    // No environment file with values, no key and no secret: `npx lumoauth init` writes them.
    assert.equal(existsSync(join(project, '.env.local')), false);
    assert.equal(existsSync(join(project, '.lumoauth')), false);
    const ignored = readFileSync(join(project, '.gitignore'), 'utf8');
    assert.match(ignored, /^\.env\.local$/m);
    assert.match(ignored, /^\.lumoauth\/$/m);

    // The next steps: the one setup command, then the start.
    const steps = out.slice(out.indexOf('Next steps'));
    assert.ok(steps.indexOf('cd invoice-desk') < steps.indexOf('npm install'));
    assert.ok(steps.indexOf('npm install') < steps.indexOf('npx lumoauth init'));
    assert.ok(steps.indexOf('npx lumoauth init') < steps.indexOf('npm run dev'));
    assert.match(out, /key fingerprint/);
    assert.doesNotMatch(out, /TOKEN|Client ID|Organization id/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

const packagesDir = fileURLToPath(new URL('../..', import.meta.url));
const versionOf = (dir) => JSON.parse(readFileSync(join(packagesDir, dir, 'package.json'), 'utf8')).version;

/** Whether the caret range `^a.b.c` accepts `version` (same major, not older; pre-releases compared as text). */
function caretAccepts(range, version) {
  const m = /^\^(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(range);
  const v = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(version);
  if (!m || !v) return false;
  const [a, b] = [m.slice(1, 4).map(Number), v.slice(1, 4).map(Number)];
  if (a[0] !== b[0] || a[0] === 0) return range === `^${version}`;
  if ((m[4] ?? '') !== (v[4] ?? '')) return range === `^${version}`;
  return b[1] > a[1] || (b[1] === a[1] && b[2] >= a[2]);
}

test('a new project depends on the SDK of this release: the pin is the workspace version', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'create-lumo-agent-'));
  try {
    const { code, out } = await scaffold(cwd, 'pinned');
    assert.equal(code, 0, out);
    const manifest = JSON.parse(readFileSync(join(cwd, 'pinned', 'package.json'), 'utf8'));
    assert.equal(manifest.name, 'pinned');
    const own = versionOf('create-lumo-agent');
    for (const [name, dir] of [['@lumoauth/agent', 'agent'], ['@lumoauth/nextjs', 'nextjs']]) {
      const range = manifest.dependencies[name];
      assert.equal(range, `^${own}`, `${name} is pinned to the version of create-lumo-agent`);
      // Fails when the scaffold and the SDK packages of the workspace have different versions:
      // the scaffold would then ask for an SDK that this release does not publish.
      assert.ok(caretAccepts(range, versionOf(dir)), `${name}: the range ${range} does not accept the workspace version ${versionOf(dir)}`);
    }
    // No other package of LumoAuth, and no placeholder in any file of the new project.
    assert.deepEqual(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).filter((name) => /lumo/i.test(name)), ['@lumoauth/agent', '@lumoauth/nextjs']);
    for (const file of walk(join(cwd, 'pinned'))) {
      assert.doesNotMatch(readFileSync(join(cwd, 'pinned', file), 'utf8'), /\{\{\w+\}\}/, file);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('no template pins a version of the SDK by hand', () => {
  const templates = fileURLToPath(new URL('../templates', import.meta.url));
  for (const name of readdirSync(templates).filter((entry) => statSync(join(templates, entry)).isDirectory())) {
    const manifest = JSON.parse(readFileSync(join(templates, name, 'package.json'), 'utf8'));
    for (const [dependency, range] of Object.entries({ ...manifest.dependencies, ...manifest.devDependencies })) {
      if (dependency.startsWith('@lumoauth/')) assert.equal(range, '{{sdkVersion}}', `${name}: ${dependency}`);
    }
  }
  assert.doesNotMatch(readFileSync(fileURLToPath(new URL('../src/index.ts', import.meta.url)), 'utf8'), /\^\d+\.\d+\.\d+/);
});

test('a project name that is not a package name is refused', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'create-lumo-agent-'));
  try {
    for (const name of ['My_App', '../escape', 'x'.repeat(65)]) {
      const { code } = await scaffold(cwd, name);
      assert.equal(code, 1, name);
    }
    assert.deepEqual(readdirSync(cwd), []);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('a folder that holds files is not written into', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'create-lumo-agent-'));
  try {
    assert.equal((await scaffold(cwd, 'twice')).code, 0);
    const before = walk(join(cwd, 'twice')).length;
    const second = await scaffold(cwd, 'twice');
    assert.equal(second.code, 1);
    assert.match(second.out, /already exists and is not empty/);
    assert.equal(walk(join(cwd, 'twice')).length, before);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
