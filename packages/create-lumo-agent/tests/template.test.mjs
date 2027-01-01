// The nextjs-agent template is the starter of the examples repository
// (examples/starters/nextjs-agent), copied by scripts/sync-template.mjs.
// These tests fail when the template and the starter differ, and when the
// template states something that its code does not do.
//
// The chat route of the template runs against the real AI SDK in
// packages/agent/guard-tests/ai-sdk/reference-application.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  LOCK_FILE,
  TEMPLATE_DIR,
  differences,
  findStarter,
  lockOf,
  templateFile,
  templateFrom,
  templateOnDisk,
} from '../scripts/template-rules.mjs';

const read = (file) => readFileSync(join(TEMPLATE_DIR, file), 'utf8');

test('the template is what the last sync wrote: no file was changed by hand', () => {
  // Runs everywhere, also without a checkout of the examples repository.
  const lock = JSON.parse(readFileSync(LOCK_FILE, 'utf8'));
  assert.deepEqual(lockOf(templateOnDisk()), lock, 'Change the starter in the examples repository, then run: npm run sync-template');
});

test('the template is the starter of the examples repository', (t) => {
  const starter = findStarter();
  if (starter === null) return t.skip('no checkout of the examples repository (set LUMO_EXAMPLES_DIR)');
  assert.deepEqual(differences(templateFrom(starter), templateOnDisk()), [], 'Run: npm run sync-template');
  assert.deepEqual(lockOf(templateFrom(starter)), JSON.parse(readFileSync(LOCK_FILE, 'utf8')));
});

test('the copy rules: a difference is found, the name and the SDK ranges become placeholders', () => {
  const have = templateOnDisk();
  const changed = new Map(have);
  changed.set('lib/lumoauth.ts', `${have.get('lib/lumoauth.ts')}\n// changed`);
  changed.delete('proxy.ts');
  changed.set('extra.ts', '');
  assert.deepEqual(differences(have, changed), ['lib/lumoauth.ts: differs from the starter', 'proxy.ts: missing in the template', 'extra.ts: in the template, and not in the starter']);

  const [name, text] = templateFile('package.json', JSON.stringify({ name: 'lumo-agent-starter', dependencies: { '@lumoauth/agent': '^9.9.9', next: '^16.0.0' } }));
  assert.equal(name, 'package.json');
  assert.deepEqual(JSON.parse(text), { name: '{{projectName}}', dependencies: { '@lumoauth/agent': '{{sdkVersion}}', next: '^16.0.0' } });
  assert.deepEqual(templateFile('.gitignore', 'x\n'), ['gitignore', 'x\n']);
});

test('the agent has no token and no secret in a file: a stored key, and a Guard with three answers', () => {
  const lib = read('lib/lumoauth.ts');
  assert.match(lib, /new LumoAgent\(\)/);
  assert.match(lib, /approvals: 'lumoauth'/);
  assert.match(lib, /blockUngranted: \['destructive', 'admin'\]/);
  const env = read('.env.example');
  assert.doesNotMatch(env, /LUMOAUTH_AGENT|CLIENT_SECRET|API_KEY=\S/);
  assert.match(env, /^LUMOAUTH_SECRET=$/m, 'the cookie secret has no value in the example file');
  assert.match(read('gitignore'), /^\.lumoauth\/$/m);
  assert.match(read('gitignore'), /^\.env\.local$/m);
});

test('the three tools carry the labels that give the three answers', () => {
  assert.match(read('lib/tools/list-invoices.ts'), /capability: 'invoices:read', risk: 'read'/);
  assert.match(read('lib/tools/delete-customer-records.ts'), /capability: 'customers:delete', risk: 'destructive'/);
  assert.match(read('lib/tools/refund-invoice.ts'), /capability: 'refunds:create', risk: 'write'/);
  // The AI SDK gets the guarded tools, never the plain ones.
  const route = read('app/api/chat/route.ts');
  assert.match(route, /tools: guardedTools\(/);
  assert.doesNotMatch(route, /streamText\(\{[^}]*\btools,\s/s);
});

test('tokens of the person stay on the server, and the chat route asks who calls first', () => {
  // The route that would hand the access token to page scripts is closed.
  assert.match(read('lib/auth.ts'), /sessionRoute: false/);
  const route = read('app/api/chat/route.ts');
  const body = route.slice(route.indexOf('export async function POST'));
  assert.ok(body.indexOf('requirePerson(request)') > 0 && body.indexOf('requirePerson(request)') < body.indexOf('request.json()'));
  // No page script reads a token.
  for (const file of ['app/chat.tsx', 'app/page.tsx']) assert.doesNotMatch(read(file), /getToken|accessToken|access_token/, file);
});

test('sign-in uses the redirect URI that the Starter App allows', () => {
  assert.match(read('.env.example'), /^NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI=http:\/\/localhost:3000\/auth\/callback$/m);
  assert.match(read('app/auth/callback/route.ts'), /export const GET = authRoutes\.callback;/);
});

test('the README names the one setup command, the Guard sentence and the section for an own sign-in', () => {
  const readme = read('README.md');
  assert.match(readme, /`npx lumoauth init` is the only setup step\./);
  assert.match(readme, /This check is made by the agent's own code through LumoAuth Guard: the tool calls do not pass through LumoAuth\./);
  assert.match(readme, /^## Keep your own sign-in$/m);
  assert.match(readme, /\*\*Users from your identity provider\*\*/);
  // No portal step and no hand-made token.
  assert.doesNotMatch(readme, /New application|Register agent|lumo agents token|LUMOAUTH_AGENT_TOKEN/);
  // Every file of the "Files" table exists.
  const files = [...readme.slice(readme.indexOf('## Files')).matchAll(/`((?:app|lib)\/[^`]+|proxy\.ts|next\.config\.js)`/g)].map((match) => match[1]);
  assert.ok(files.length >= 15);
  const have = templateOnDisk();
  for (const file of files) assert.ok(have.has(file), `README names ${file}`);
});
