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
    approval: { status: 'approved', approved: true, token: 'secret-approval-token', approvedBy: PERSON.sub, respondedAt: '2026-01-01T00:00:00Z' },
    enrolled: true,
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
  // The person's permission check.
  '@lumoauth/client': `
    const w = globalThis.__lumoAgentTest;
    export class LumoAuth {
      constructor(config) {
        this.permissions = { check: async (p) => { w.checks.push([config.token, p]); return w.personAllowed; } };
      }
    }`,
  // The agent: it holds no token of its own making. A machine that is not
  // enrolled throws LumoAuthConfigError on the first call, as the SDK does.
  '@lumoauth/agent': `
    const w = globalThis.__lumoAgentTest;
    export class LumoAuthApiError extends Error { constructor(m, s) { super(m); this.statusCode = s; } }
    export class LumoAuthConfigError extends Error {}
    export class LumoAuthApprovalNotDeliveredError extends Error { constructor(r) { super(r); this.reason = r; } }
    w.errors = { LumoAuthApiError, LumoAuthConfigError, LumoAuthApprovalNotDeliveredError };
    const enrolled = () => { if (!w.enrolled) throw new LumoAuthConfigError('This agent has no credential.'); };
    export class LumoAgent {
      constructor(options) {
        (w.created ??= []).push(options);
        this.isAllowed = async (c, context) => { enrolled(); w.asked.push([c, context]); return w.agentAllowed; };
        this.approvals = {
          requestAndWait: async (r) => { enrolled(); w.approvals.push(r); if (w.approvalError) throw w.approvalError; return w.approval; },
        };
      }
    }`,
};

const routes = {};
before(async () => {
  process.env.NEXT_PUBLIC_LUMOAUTH_URL = 'https://lumo.example';
  process.env.NEXT_PUBLIC_LUMOAUTH_ORG_ID = 'acme-corp';
  // A token that an old set-up left in the environment: the agent never uses it.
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
    await assert.rejects(call(name), /NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI/);
    nothingHappened();
  });
}

test('/api/agent asks for the capability reports:send as the agent', async () => {
  const res = await call('agent');
  assert.equal(res.status, 200);
  assert.deepEqual(world.asked, [['reports:send', { task: 'send-monthly-report' }]]);

  world.agentAllowed = false;
  const denied = await call('agent');
  assert.equal(denied.status, 403);
  assert.deepEqual(denied.json, { error: 'denied', capability: 'reports:send' });
});

test('/api/approval asks the signed-in person, whatever the request says', async () => {
  const other = 'ceo@example.com';
  const res = await call('approval', { body: { ...wire, onBehalfOf: other, approver: other, userId: other, action: other } });
  assert.equal(res.status, 200);
  const [request] = world.approvals;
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
  world.approval = { status: 'denied', approved: false, token: 'secret-approval-token', reason: 'no' };
  answers.push(await call('approval'));
  assert.equal(answers[2].status, 403);
  for (const { text } of answers) assert.doesNotMatch(text, /token/i);
});

test('what LumoAuth says about the approval request stays on the server', async () => {
  // Everything that a result of the SDK can carry. The page of the owner
  // (`approvalUrl`) has the approval token in its address.
  const extras = {
    token: 'secret-approval-token',
    approvalUrl: 'https://app.lumoauth.dev/account/agent-actions/secret-approval-token',
    delivery: ['push', 'inbox'],
    maxUses: 1,
    usesRemaining: 1,
    redeemableUntil: '2026-12-24T15:20:00+00:00',
    authorizationDetails: { type: 'wires', amount: '4500.00' },
    taskId: 'wire-internal-id',
  };
  const outcomes = [
    { status: 'approved', approved: true, approvedBy: PERSON.sub, respondedAt: '2026-01-01T00:00:00Z' },
    { status: 'denied', approved: false, reason: 'no' },
    { status: 'pending', approved: false },
    { status: 'expired', approved: false },
  ];
  for (const outcome of outcomes) {
    world.approval = { ...outcome, ...extras };
    const res = await call('approval');
    assert.doesNotMatch(res.text, /secret-approval-token|approvalUrl|approval_url|delivery|agent-actions|maxUses|usesRemaining|redeemableUntil|authorizationDetails|wire-internal-id/, outcome.status);
    const allowed = outcome.approved ? ['ok', 'description', 'approvedBy', 'respondedAt'] : ['error', 'status', 'reason'];
    for (const member of Object.keys(res.json)) assert.ok(allowed.includes(member), `${outcome.status}: the answer has the member ${member}`);
  }
  // The route names the members of its answers one by one.
  const route = readFileSync(join(template, 'app/api/approval/route.ts'), 'utf8');
  assert.doesNotMatch(route, /\.\.\.approval\b|json\(approval\)|approval\.token\s*[,}]|token:\s*approval/);
});

test('each wire has its own task ID', async () => {
  await call('approval');
  await call('approval');
  const ids = world.approvals.map((r) => r.taskId);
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

test('the agent loads the enrollment of this app, and gets no token and no secret from the environment', async () => {
  await call('agent');
  await call('approval');
  assert.ok(world.created.length >= 1);
  for (const options of world.created) {
    assert.deepEqual(Object.keys(options).sort(), ['baseUrl', 'orgId', 'profile']);
    assert.equal(options.baseUrl, 'https://lumo.example');
    assert.equal(options.orgId, 'acme-corp');
    assert.ok(!JSON.stringify(options).includes('agent-access-token'));
  }
});

test('on a machine that is not enrolled, both routes answer 503 and nothing runs', async () => {
  world.enrolled = false;
  const log = console.error;
  console.error = () => {};
  try {
    for (const name of ['agent', 'approval']) {
      const res = await call(name);
      assert.equal(res.status, 503, name);
      assert.equal(res.json.error, 'agent_not_enrolled');
      assert.match(res.json.reason, /npm run enroll/);
    }
  } finally {
    console.error = log;
  }
  nothingHappened();
});

test('/api/approval lets the wire through only for approved: true', async () => {
  for (const approval of [
    { status: 'denied', approved: false, reason: 'no' },
    { status: 'expired', approved: false },
    { status: 'pending', approved: false },
    // An answer of an odd shape is not an approval.
    { status: 'approved' },
    { status: 'approved', approved: 'true' },
    { approved: 1 },
    {},
  ]) {
    world.approval = approval;
    const res = await call('approval');
    assert.equal(res.status, 403, JSON.stringify(approval));
    assert.equal(res.json.error, 'denied');
    assert.notEqual(res.json.ok, true);
  }
});

function files(dir) {
  return readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
}

test('tokens stay on the server, and every changing route asks who calls', () => {
  for (const file of files(template)) {
    const src = readFileSync(file, 'utf8');
    if (/^'use client'/m.test(src)) {
      assert.doesNotMatch(src, /getToken|accessToken|Authorization|LUMOAUTH_(SECRET|AGENT_TOKEN)|lib\/(lumo|session)|@lumoauth\/agent/, file);
    }
    assert.doesNotMatch(src, /dangerouslySetInnerHTML|NEXT_PUBLIC_\w*(SECRET|TOKEN)/, file);
    if (/app[\\/]api[\\/](?!auth)/.test(file)) {
      const handlers = src.match(/export async function (POST|PUT|PATCH|DELETE)\b/g) ?? [];
      const guards = src.match(/const person = await requirePerson\(request\);\n {2}if \(person instanceof Response\) return person;/g) ?? [];
      assert.ok(handlers.length > 0 && handlers.length === guards.length, `${file}: each handler starts with requirePerson()`);
    }
  }
  assert.match(readFileSync(join(template, 'lib/auth.ts'), 'utf8'), /sessionRoute: false/);
  // The agent is created in one file, and that file cannot reach a browser bundle.
  assert.match(readFileSync(join(template, 'lib/lumo.ts'), 'utf8'), /^import 'server-only';/);
});

test('the scaffold starts with LumoAgent.enroll and asks for no agent token or secret', () => {
  const enroll = readFileSync(join(template, 'scripts/enroll.mjs'), 'utf8');
  assert.match(enroll, /await LumoAgent\.enroll\(/);
  // The person gets the link, the code and the fingerprint, and nothing else of the flow.
  assert.match(enroll, /verificationUriComplete/);
  assert.match(enroll, /userCode/);
  assert.match(enroll, /keyFingerprint/);
  assert.doesNotMatch(enroll, /enrollmentCode|privateKey|console\.(log|error)\([^)]*\berr\b\s*\)/);

  const manifest = JSON.parse(readFileSync(join(template, 'package.json'), 'utf8'));
  assert.equal(manifest.scripts.enroll, 'node --env-file=.env.local scripts/enroll.mjs');
  assert.match(manifest.scripts.dev, /^npm run enroll && next dev$/);
  assert.ok(manifest.dependencies['@lumoauth/agent']);

  // No file of the template reads or names a pasted agent credential.
  for (const file of files(template)) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /LUMOAUTH_AGENT_(TOKEN|CLIENT_SECRET|PRIVATE_KEY|API_KEY)|AGENT_CLIENT_SECRET|lumo agents token/, file);
  }
});

test('.env.example holds no token and no secret, and only standard names', () => {
  const env = readFileSync(join(template, '.env.example'), 'utf8');
  const lines = env.split('\n').filter((line) => line && !line.startsWith('#'));
  const names = lines.map((line) => line.split('=')[0]);
  assert.deepEqual(names, ['NEXT_PUBLIC_LUMOAUTH_URL', 'NEXT_PUBLIC_LUMOAUTH_ORG_ID', 'NEXT_PUBLIC_LUMOAUTH_CLIENT_ID', 'NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI', 'LUMOAUTH_SECRET']);
  for (const line of lines) {
    const [name, value] = [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)];
    if (/SECRET|TOKEN|KEY|PASSWORD/.test(name)) assert.equal(value, '', `${name} has no value in the file that people commit`);
  }
  assert.doesNotMatch(env, /TOKEN|NEXT_PUBLIC_LUMOAUTH_DOMAIN/);
});

test('the generated README explains the first run: the link, the code and the fingerprint', () => {
  const readme = readFileSync(join(template, 'README.md'), 'utf8');
  assert.match(readme, /## The first run/);
  for (const word of [/Open the link/, /same code/, /key fingerprint/, /do not approve/, /npm run enroll -- --replace/, /~\/\.lumoauth\/agents/]) {
    assert.match(readme, word);
  }
  assert.doesNotMatch(readme, /LUMOAUTH_AGENT_TOKEN|lumo agents token|Client ID and secret/);
});

test('sign-in uses a redirect URI that the Starter App allows', () => {
  const env = readFileSync(join(template, '.env.example'), 'utf8');
  assert.match(env, /^NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI=http:\/\/localhost:3000\/auth\/callback$/m);
  assert.ok(statSync(join(template, 'app/auth/callback/route.ts')).isFile());
  assert.match(env, /^LUMOAUTH_SECRET=$/m, 'no secret in the file that people commit');
});
