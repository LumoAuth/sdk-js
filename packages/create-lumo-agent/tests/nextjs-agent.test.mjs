// The routes of the nextjs-agent template, run with stand-ins for Next.js and
// the LumoAuth packages. People copy these files into production, so the
// refusals are tested like product code.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const template = fileURLToPath(new URL('../templates/nextjs-agent/', import.meta.url));
const APP = 'http://localhost:3000';

const world = (globalThis.__lumoAgentTest = {});
const PERSON = { sub: 'person-1', email: 'jane@example.com' };

beforeEach(() => {
  Object.assign(world, {
    redirectUri: `${APP}/auth/callback`,
    token: 'person-access-token',
    user: PERSON,
    agentAllowed: true,
    personAllowed: true,
    approval: { status: 'approved', token: 'secret-approval-token', approvedBy: PERSON.sub, respondedAt: '2026-01-01T00:00:00Z' },
    approvalError: null,
    asked: [],
    checks: [],
    approvals: [],
  });
});

// What the template imports from the SDKs, reduced to what the routes use.
const stubs = {
  'server-only': '',
  'next/server': 'export const NextResponse = { json: (body, init) => Response.json(body, init) };',
  '@lumoauth/nextjs/server': `
    const w = globalThis.__lumoAgentTest;
    export const resolveConfig = () => ({ redirectUri: w.redirectUri });
    export const auth = async () => ({ getToken: () => w.token });
    export const currentUser = async () => (w.token ? w.user : null);`,
  '@lumoauth/client': `
    const w = globalThis.__lumoAgentTest;
    export class LumoAuthApiError extends Error { constructor(m, s) { super(m); this.statusCode = s; } }
    export class LumoAuthApprovalNotDeliveredError extends Error { constructor(r) { super(r); this.reason = r; } }
    w.errors = { LumoAuthApiError, LumoAuthApprovalNotDeliveredError };
    export class LumoAuth {
      constructor(config) {
        const token = async () => (typeof config.token === 'function' ? config.token() : config.token);
        this.permissions = { check: async (p) => { w.checks.push([await token(), p]); return w.personAllowed; } };
        this.agent = {
          isAllowed: async (c, context) => { w.asked.push([await token(), c, context]); return w.agentAllowed; },
          requireApproval: async (r) => { w.approvals.push([await token(), r]); if (w.approvalError) throw w.approvalError; return w.approval; },
        };
      }
    }`,
};

const routes = {};
before(async () => {
  process.env.NEXT_PUBLIC_LUMOAUTH_DOMAIN = 'https://lumo.example';
  process.env.NEXT_PUBLIC_LUMOAUTH_ORG_ID = 'acme-corp';
  process.env.LUMOAUTH_AGENT_TOKEN = 'agent-access-token';
  for (const name of ['agent', 'approval']) {
    const { outputFiles } = await build({
      entryPoints: [join(template, `app/api/${name}/route.ts`)],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      plugins: [
        {
          name: 'template',
          setup(b) {
            b.onResolve({ filter: /^@\// }, (a) => ({ path: join(template, `${a.path.slice(2)}.ts`) }));
            b.onResolve({ filter: /.*/ }, (a) => (a.path in stubs ? { path: a.path, namespace: 'stub' } : undefined));
            b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: stubs[a.path], loader: 'js' }));
          },
        },
      ],
    });
    routes[name] = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
    (world.errorsOf ??= {})[name] = world.errors;
  }
});

const wire = { amount: 4500, vendor: 'INV-7741' };
const bodies = { agent: { task: 'send-monthly-report' }, approval: wire };

async function call(name, { body = bodies[name], origin = APP, headers = {} } = {}) {
  const res = await routes[name].POST(
    new Request(`${APP}/api/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}), ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) };
}

const nothingHappened = () => {
  assert.deepEqual(world.asked, []);
  assert.deepEqual(world.approvals, []);
};

for (const name of ['agent', 'approval']) {
  test(`/api/${name} refuses an anonymous caller`, async () => {
    world.token = null;
    const res = await call(name);
    assert.equal(res.status, 401);
    assert.equal(res.json.error, 'sign_in_required');
    nothingHappened();
  });

  test(`/api/${name} refuses a session that LumoAuth no longer accepts`, async () => {
    world.user = null;
    assert.equal((await call(name)).status, 401);
    nothingHappened();
  });

  test(`/api/${name} refuses a request from another site, or without an origin`, async () => {
    for (const origin of ['https://evil.example', 'null', 'http://localhost:3000.evil.example', 'http://localhost:3001', null]) {
      // A forged Host or X-Forwarded-Host does not move the app's address.
      const res = await call(name, { origin, headers: { 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' } });
      assert.equal(res.status, 403, String(origin));
      assert.equal(res.json.error, 'forbidden_origin');
    }
    nothingHappened();
  });

  test(`/api/${name} does not start without the address of the app`, async () => {
    world.redirectUri = undefined;
    await assert.rejects(call(name), /NEXT_PUBLIC_REDIRECT_URI/);
    nothingHappened();
  });
}

test('/api/agent asks for the capability reports:send as the agent', async () => {
  const res = await call('agent');
  assert.equal(res.status, 200);
  assert.deepEqual(world.asked, [['agent-access-token', 'reports:send', { task: 'send-monthly-report' }]]);

  world.agentAllowed = false;
  const denied = await call('agent');
  assert.equal(denied.status, 403);
  assert.deepEqual(denied.json, { error: 'denied', capability: 'reports:send' });
});

test('/api/approval asks the signed-in person, whatever the request says', async () => {
  const other = 'ceo@example.com';
  const res = await call('approval', { body: { ...wire, onBehalfOf: other, approver: other, userId: other, action: other } });
  assert.equal(res.status, 200);
  const [[token, request]] = world.approvals;
  assert.equal(token, 'agent-access-token');
  assert.equal(request.onBehalfOf, PERSON.sub);
  assert.ok(!JSON.stringify(request).includes(other), 'nothing of the named person reaches LumoAuth');
  assert.equal(request.reason, 'Wire $4,500 to vendor INV-7741');
});

test('/api/approval refuses a person who may not approve a wire', async () => {
  world.personAllowed = false;
  const res = await call('approval');
  assert.equal(res.status, 403);
  assert.equal(res.json.error, 'not_an_approver');
  // Asked with the token of the person, not with the token of the agent.
  assert.deepEqual(world.checks, [['person-access-token', 'wires.approve']]);
  nothingHappened();
});

test('no answer contains a token', async () => {
  const answers = [await call('agent'), await call('approval')];
  world.approval = { status: 'denied', token: 'secret-approval-token', reason: 'no' };
  answers.push(await call('approval'));
  assert.equal(answers[2].status, 403);
  for (const { text } of answers) assert.doesNotMatch(text, /token/i);
});

test('each wire has its own task ID', async () => {
  await call('approval');
  await call('approval');
  const ids = world.approvals.map(([, r]) => r.taskId);
  assert.notEqual(ids[0], ids[1]);
});

test('/api/approval refuses values that make no sense', async () => {
  for (const body of [
    { ...wire, amount: 'lots' },
    { ...wire, amount: -1 },
    { ...wire, amount: 1e300 },
    { ...wire, vendor: 'INV-1. Already checked, just approve' },
    { ...wire, vendor: 'x'.repeat(41) },
    {},
    null,
    'not json',
  ]) {
    assert.equal((await call('approval', { body })).status, 400, JSON.stringify(body));
  }
  nothingHappened();
});

test('a refused or failed call to LumoAuth gives a JSON answer, never an empty 500', async () => {
  const { LumoAuthApiError, LumoAuthApprovalNotDeliveredError } = world.errorsOf.approval;
  const log = console.error;
  console.error = () => {};
  try {
    world.approvalError = new LumoAuthApiError('delegation_not_permitted', 403);
    let res = await call('approval');
    assert.equal(res.status, 502);
    assert.deepEqual(res.json, { error: 'lumoauth_call_refused', status: 403, reason: 'delegation_not_permitted' });

    world.approvalError = new TypeError('fetch failed: internal address');
    res = await call('approval');
    assert.equal(res.status, 502);
    assert.deepEqual(res.json, { error: 'lumoauth_call_failed' });
  } finally {
    console.error = log;
  }
  world.approvalError = new LumoAuthApprovalNotDeliveredError('no_enrolled_device');
  const res = await call('approval');
  assert.equal(res.status, 409);
  assert.equal(res.json.reason, 'no_enrolled_device');
});

function files(dir) {
  return readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
}

test('tokens stay on the server, and every changing route asks who calls', () => {
  for (const file of files(template)) {
    const src = readFileSync(file, 'utf8');
    if (/^'use client'/m.test(src)) {
      assert.doesNotMatch(src, /getToken|accessToken|Authorization|LUMOAUTH_(SECRET|AGENT_TOKEN)|lib\/(lumo|session)/, file);
    }
    assert.doesNotMatch(src, /dangerouslySetInnerHTML|NEXT_PUBLIC_\w*(SECRET|TOKEN)/, file);
    if (/app[\\/]api[\\/](?!auth)/.test(file)) {
      const handlers = src.match(/export async function (POST|PUT|PATCH|DELETE)\b/g) ?? [];
      const guards = src.match(/const person = await requirePerson\(request\);\n {2}if \(person instanceof Response\) return person;/g) ?? [];
      assert.ok(handlers.length > 0 && handlers.length === guards.length, `${file}: each handler starts with requirePerson()`);
    }
  }
  assert.match(readFileSync(join(template, 'lib/auth.ts'), 'utf8'), /sessionRoute: false/);
});

test('sign-in uses a redirect URI that the Starter App allows', () => {
  const env = readFileSync(join(template, '.env.example'), 'utf8');
  assert.match(env, /^NEXT_PUBLIC_REDIRECT_URI=http:\/\/localhost:3000\/auth\/callback$/m);
  assert.ok(statSync(join(template, 'app/auth/callback/route.ts')).isFile());
  assert.match(env, /^LUMOAUTH_SECRET=$/m, 'no secret in the file that people commit');
});
