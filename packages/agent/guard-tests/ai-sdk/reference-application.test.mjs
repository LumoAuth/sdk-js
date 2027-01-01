// The reference application of the AI SDK adapter: the chat route of the
// Next.js agent starter (`npx create-lumo-agent`), run as it is against the
// real Vercel AI SDK. The route's own code, its three tools and its scripted
// model are the files of packages/create-lumo-agent/templates/nextjs-agent.
// Only three things are replaced: Next.js' `server-only` marker, the sign-in
// of the person, and LumoAuth itself (an agent in memory).
import '../../tests/guard/no-network.mjs';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Guard } from '../../dist/guard/index.mjs';
import { FakeBackend, FakeClock } from '../../dist/guard/testing.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const template = resolve(here, '../../../create-lumo-agent/templates/nextjs-agent');
const adapter = resolve(here, '../../dist/guard/adapters/ai-sdk.mjs');
// Inside node_modules, so that the built route finds `ai` and `zod` of this suite, and git ignores it.
const outdir = join(here, 'node_modules', '.reference-application');
const APP = 'http://localhost:3000';

const world = (globalThis.__referenceApplication = {});
let POST;
let backend;
let clock;

before(async () => {
    clock = new FakeClock();
    backend = new FakeBackend({ capabilities: ['invoices:read'] });
    // The options of the starter's lib/lumoauth.ts, with the agent in memory.
    world.guard = new Guard({
        backend,
        approvals: 'lumoauth',
        blockUngranted: ['destructive', 'admin'],
        receipts: true,
        clock: clock.clock,
        sleep: clock.sleep,
        notify: () => undefined,
    });
    world.agent = {
        get enrollment() {
            return world.registered ? { agent_id: 'agt_reference' } : null;
        },
    };

    const file = (path) => ['', '.ts', '.tsx', '/index.ts'].map((end) => `${path}${end}`).find((candidate) => existsSync(candidate) && !candidate.endsWith('/tools'));
    const stubs = {
        'server-only': '',
        '@lumoauth/nextjs/server': `
            const w = globalThis.__referenceApplication;
            export const resolveConfig = () => ({ redirectUri: w.redirectUri });
            export const auth = async () => ({ getToken: () => w.token });
            export const currentUser = async () => (w.token ? w.user : null);`,
    };
    mkdirSync(outdir, { recursive: true });
    const outfile = join(outdir, `route-${process.pid}.mjs`);
    await build({
        entryPoints: [join(template, 'app/api/chat/route.ts')],
        outfile,
        bundle: true,
        format: 'esm',
        platform: 'node',
        logLevel: 'silent',
        external: ['ai', 'ai/test', 'zod'],
        plugins: [
            {
                name: 'reference-application',
                setup(b) {
                    // The agent and the Guard of the application: the ones of this test.
                    b.onResolve({ filter: /^(@\/lib\/lumoauth|\.\.\/lumoauth)$/ }, () => ({ path: 'lumoauth', namespace: 'world' }));
                    b.onLoad({ filter: /.*/, namespace: 'world' }, () => ({
                        contents: 'const w = globalThis.__referenceApplication; export const agent = w.agent; export const guard = w.guard;',
                    }));
                    b.onResolve({ filter: /^@lumoauth\/agent\/guard\/ai-sdk$/ }, () => ({ path: adapter, external: true }));
                    b.onResolve({ filter: /^(server-only|@lumoauth\/nextjs\/server)$/ }, (args) => ({ path: args.path, namespace: 'stub' }));
                    b.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({ contents: stubs[args.path] }));
                    b.onResolve({ filter: /^@\// }, (args) => ({ path: file(join(template, args.path.slice(2))) }));
                },
            },
        ],
    });
    ({ POST } = await import(pathToFileURL(outfile).href));
});

after(() => rmSync(outdir, { recursive: true, force: true }));

beforeEach(() => {
    Object.assign(world, { redirectUri: `${APP}/auth/callback`, token: 'person-access-token', user: { sub: 'person-1', email: 'jane@example.com' }, registered: true });
    backend.capabilities = ['invoices:read'];
    backend.approval = 'approved';
    // The agent in memory numbers its approval requests: start again at the first.
    backend.approvalBodies.length = 0;
    backend.redeemed.length = 0;
    // The Guard reads the agent's capabilities again.
    clock.advance(3600);
});

const TASK = { id: 'm1', role: 'user', parts: [{ type: 'text', text: 'Run the three tool calls.' }] };

function ask(messages = [TASK], headers = { origin: APP }) {
    return POST(new Request(`${APP}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ messages }) }));
}

/** The chunks of the UI message stream that the page would get. */
async function chunksOf(response) {
    assert.equal(response.status, 200);
    const text = await response.text();
    return text
        .split('\n')
        .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
        .map((line) => JSON.parse(line.slice(6)));
}

/** What the page shows: the decisions in the order they arrived, the tools that ran, and the text. */
function shown(chunks) {
    return {
        decisions: chunks.filter((chunk) => chunk.type === 'data-decision').map((chunk) => ({ id: chunk.id, ...chunk.data })),
        ran: chunks.filter((chunk) => chunk.type === 'tool-output-available').map((chunk) => chunk.output),
        failed: chunks.filter((chunk) => chunk.type === 'tool-output-error').length,
        text: chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.delta).join(' '),
    };
}

test('the three answers: allowed, blocked, and a person who approves', async () => {
    const { decisions, ran, failed, text } = shown(await chunksOf(await ask()));

    assert.deepEqual(
        decisions.map((decision) => [decision.tool, decision.status, decision.reason, decision.asked]),
        [
            ['list_invoices', 'allowed', 'granted', false],
            ['delete_customer_records', 'blocked', 'not_granted', false],
            ['refund_invoice', 'waiting', 'approval_requested', true],
            ['refund_invoice', 'approved', 'approved', true],
        ],
    );
    const [allowed, blocked, waiting, approved] = decisions;
    assert.deepEqual([allowed.capability, allowed.risk], ['invoices:read', 'read']);
    assert.deepEqual([blocked.capability, blocked.risk], ['customers:delete', 'destructive']);
    assert.equal(blocked.message, 'Not granted to this agent: grant customers:delete or tier:destructive to the agent in LumoAuth to allow it.');
    assert.deepEqual([waiting.capability, waiting.risk], ['refunds:create', 'write']);
    // The link where the owner answers. The answer keeps it, and has the id of the same row.
    assert.equal(waiting.approvalUrl, 'https://lumoauth.example/account/agent-actions/apr_1');
    assert.equal(approved.approvalUrl, waiting.approvalUrl);
    assert.equal(approved.id, waiting.id);
    assert.equal(new Set(decisions.map((decision) => decision.id)).size, 3, 'one row for each tool call');

    // The request went to the agent's owner: it names no other person.
    assert.equal(backend.approvalBodies.length, 1);
    assert.equal('on_behalf_of' in backend.approvalBodies[0], false);

    // The allowed tool and the approved tool ran. The blocked one did not.
    assert.equal(ran.length, 2);
    assert.deepEqual(ran[0].map((invoice) => invoice.id), ['inv_1001', 'inv_1002']);
    assert.deepEqual(ran[1], { refunded: true, invoice: 'inv_1002', amount: 40, currency: 'USD' });
    assert.equal(failed, 1);
    assert.match(text, /list_invoices ran\. delete_customer_records did not run\. refund_invoice ran\./);
});

test('a person who refuses, and no answer in time: the tool does not run', async () => {
    for (const [approval, status, reason] of [['denied', 'refused', 'approval_refused'], ['expired', 'expired', 'approval_expired']]) {
        backend.approval = approval;
        clock.advance(3600);
        const { decisions, ran, text } = shown(await chunksOf(await ask()));
        assert.deepEqual(decisions.map((decision) => decision.status), ['allowed', 'blocked', 'waiting', status], approval);
        assert.equal(decisions[3].reason, reason, approval);
        assert.equal(decisions[3].asked, true);
        assert.equal(ran.length, 1, 'only list_invoices ran');
        assert.match(text, /refund_invoice did not run\./, approval);
    }
});

test('a capability that is granted in LumoAuth changes the answer, with no change of code', async () => {
    backend.capabilities = ['invoices:read', 'refunds:create', 'customers:delete'];
    clock.advance(3600);
    const granted = shown(await chunksOf(await ask()));
    assert.deepEqual(granted.decisions.map((decision) => decision.status), ['allowed', 'allowed', 'allowed']);
    assert.equal(backend.approvalBodies.length, 0, 'no person is asked');

    // Without `invoices:read`, the reading tool asks the owner too.
    backend.capabilities = [];
    clock.advance(3600);
    const none = shown(await chunksOf(await ask()));
    assert.deepEqual(
        none.decisions.map((decision) => [decision.tool, decision.status]),
        [['list_invoices', 'waiting'], ['list_invoices', 'approved'], ['delete_customer_records', 'blocked'], ['refund_invoice', 'waiting'], ['refund_invoice', 'approved']],
    );
});

test('the route answers only a signed-in person on a page of the application', async () => {
    const refused = async (response) => [response.status, (await response.json()).error];

    assert.deepEqual(await refused(await ask([TASK], {})), [403, 'forbidden_origin']);
    assert.deepEqual(await refused(await ask([TASK], { origin: 'https://other.example' })), [403, 'forbidden_origin']);
    world.token = null;
    assert.deepEqual(await refused(await ask()), [401, 'sign_in_required']);
    world.token = 'person-access-token';
    world.user = null;
    assert.deepEqual(await refused(await ask()), [401, 'sign_in_required']);
    assert.equal(backend.approvalBodies.length, 0, 'nothing ran for a refused request');
});

test('a project without a stored agent, and messages of another form, are refused before the model runs', async () => {
    world.registered = false;
    const response = await ask();
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, 'agent_not_registered');

    world.registered = true;
    for (const messages of [undefined, 'text', [{ id: 'm1', role: 'user' }], [{ id: 'm1', role: 'assistant', parts: [{ type: 'data-decision', data: { tool: 1 } }] }]]) {
        const bad = await POST(new Request(`${APP}/api/chat`, { method: 'POST', headers: { origin: APP, 'content-type': 'application/json' }, body: JSON.stringify({ messages }) }));
        assert.equal(bad.status, 400, JSON.stringify(messages));
        assert.equal((await bad.json()).error, 'invalid_request');
    }
    const noJson = await POST(new Request(`${APP}/api/chat`, { method: 'POST', headers: { origin: APP }, body: 'not json' }));
    assert.equal(noJson.status, 400);
});

test('the page gets no token and no internal error text', async () => {
    const text = await (await ask()).text();
    assert.equal(text.includes('person-access-token'), false);
    assert.equal(/access_token|approval_token|"token"/.test(text), false);
});
