import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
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
      assert.match(local, /^NEXT_PUBLIC_LUMOAUTH_DOMAIN=https:\/\/app\.lumoauth\.dev$/m);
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
