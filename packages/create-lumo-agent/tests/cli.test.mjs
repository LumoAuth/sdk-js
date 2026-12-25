import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));

/** Runs the CLI and presses Enter at each of its three questions (the defaults). */
function scaffold(cwd, name) {
  return new Promise((done, fail) => {
    const run = spawn(process.execPath, [cli, name, '--no-install'], { cwd });
    const timer = setTimeout(() => run.kill(), 20_000);
    const questions = [/LumoAuth domain/, /Organization id/, /Client ID/];
    let out = '';
    run.stdout.on('data', (data) => {
      out += data;
      while (questions[0]?.test(out)) {
        questions.shift();
        run.stdin.write('\n');
      }
    });
    run.on('error', fail);
    run.on('close', (code) => {
      clearTimeout(timer);
      done({ code, out });
    });
  });
}

test('the CLI writes .env.local with a new secret, and keeps it out of .env.example', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'create-lumo-agent-'));
  try {
    const secrets = [];
    for (const name of ['one', 'two']) {
      const { code, out } = await scaffold(cwd, name);
      assert.equal(code, 0, out);
      const local = readFileSync(join(cwd, name, '.env.local'), 'utf8');
      const example = readFileSync(join(cwd, name, '.env.example'), 'utf8');
      assert.match(local, /^NEXT_PUBLIC_LUMOAUTH_URL=https:\/\/app\.lumoauth\.dev$/m);
      // No token and no secret of the agent, in either file.
      assert.doesNotMatch(local + example, /LUMOAUTH_AGENT|TOKEN/);
      assert.match(example, /^LUMOAUTH_SECRET=$/m);
      assert.match(readFileSync(join(cwd, name, '.gitignore'), 'utf8'), /^\.env\.local$/m);
      if (process.platform !== 'win32') assert.equal(statSync(join(cwd, name, '.env.local')).mode & 0o077, 0);
      assert.ok(existsSync(join(cwd, name, 'app/api/auth/[...lumoauth]/route.ts')));
      secrets.push(local.match(/^LUMOAUTH_SECRET=([A-Za-z0-9_-]{43})$/m)?.[1]);
    }
    assert.ok(secrets[0] && secrets[1]);
    assert.notEqual(secrets[0], secrets[1]);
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
    const own = versionOf('create-lumo-agent');
    for (const [name, dir] of [['@lumoauth/agent', 'agent'], ['@lumoauth/client', 'client'], ['@lumoauth/nextjs', 'nextjs']]) {
      const range = manifest.dependencies[name];
      assert.equal(range, `^${own}`, `${name} is pinned to the version of create-lumo-agent`);
      // Fails when the scaffold and the SDK packages of the workspace have different versions:
      // the scaffold would then ask for an SDK that this release does not publish.
      assert.ok(caretAccepts(range, versionOf(dir)), `${name}: the range ${range} does not accept the workspace version ${versionOf(dir)}`);
    }
    // No placeholder is left in any file of the new project.
    const walk = (dir) => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? walk(join(dir, f)) : [join(dir, f)]));
    for (const file of walk(join(cwd, 'pinned'))) {
      assert.doesNotMatch(readFileSync(file, 'utf8'), /\{\{\w+\}\}/, file);
    }
    assert.match(readFileSync(join(cwd, 'pinned', 'lib/agent-config.mjs'), 'utf8'), /AGENT_PROFILE = 'pinned'/);
    // The next steps name the first run, and no token.
    assert.match(out, /npm run dev/);
    assert.match(out, /key fingerprint/);
    assert.doesNotMatch(out, /LUMOAUTH_AGENT_TOKEN/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('no template pins a version of the SDK by hand', () => {
  const templates = fileURLToPath(new URL('../templates', import.meta.url));
  for (const name of readdirSync(templates)) {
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
