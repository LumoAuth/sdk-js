// The helpers of the shared modules that the contract added: tool-call
// receipts, usage tracking, a parent task for jit.createTask, transaction
// tokens and identity assertions (ID-JAG).
// The cases come from sdk-contract/vectors/{tool-call-receipts,
// usage-tracking,transaction-tokens,identity-assertion}.json.
//
// Skips the vector cases when the contract is not checked out next to sdk-js
// (LUMO_SDK_CONTRACT overrides the location).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { inspect } from 'node:util';

import {
    AgentsModule,
    AuthModule,
    HttpClient,
    IDENTITY_ASSERTION,
    JitModule,
    LumoAuthApiError,
    LumoAuthConfigError,
    LumoAuthValidationError,
    TOKEN_TYPES,
    TRANSACTION_TOKEN,
    UsageTracker,
    argumentsSha256,
    canonicalArgumentsJson,
    tokensFromUsage,
    toolCallReceipt,
    traceIdOf,
} from '../dist/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = [process.env.LUMO_SDK_CONTRACT, resolve(HERE, '../../../../sdk-contract')]
    .filter(Boolean)
    .find((d) => existsSync(resolve(d, 'vectors/tool-call-receipts.json')));
const skip = !CONTRACT && 'sdk-contract not found';
const load = (name) => (CONTRACT ? JSON.parse(readFileSync(resolve(CONTRACT, `vectors/${name}.json`), 'utf8')) : null);
const receipts = load('tool-call-receipts');
const usage = load('usage-tracking');
const txn = load('transaction-tokens');
const idJag = load('identity-assertion');

const BASE = 'https://app.lumoauth.dev';
const ORG = 'acme';

function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** A module on an HttpClient that records its requests and answers from `answers`, in order. */
function recorded(Module, answers = [{}]) {
    const calls = [];
    let index = 0;
    const http = new HttpClient({
        baseUrl: BASE,
        orgId: ORG,
        token: 'agent-tok',
        traceparent: true,
        fetch: async (url, init = {}) => {
            calls.push({ url: String(url), method: init.method, headers: { ...(init.headers ?? {}) }, body: init.body ? JSON.parse(init.body) : undefined });
            const step = answers[Math.min(index++, answers.length - 1)];
            return 'body' in step ? jsonResponse(step.body, step.status) : jsonResponse(step);
        },
    });
    return { module: new Module(http, ORG), calls };
}

/** The receipt of the vector (snake_case members) as the SDK's receipt object. */
function camelReceipt(r) {
    const out = { tool: r.tool, decision: r.decision };
    if ('server_id' in r) out.serverId = r.server_id;
    if ('outcome' in r) out.outcome = r.outcome;
    if ('duration_ms' in r) out.durationMs = r.duration_ms;
    if ('arguments_sha256' in r) out.argumentsSha256 = r.arguments_sha256;
    if ('audit_id' in r) out.auditId = r.audit_id;
    if ('occurred_at' in r) out.occurredAt = r.occurred_at;
    if ('error_code' in r) out.errorCode = r.error_code;
    if ('action_id' in r) out.actionId = r.action_id;
    if ('task_id' in r) out.taskId = r.task_id;
    if ('traceparent' in r) out.traceparent = r.traceparent;
    if ('arguments' in r) out.arguments = r.arguments;
    return out;
}

// ── Tool-call receipts: the digest ────────────────────────────────────

for (const [index, c] of (receipts?.digest_cases ?? []).entries()) {
    test(`argumentsSha256 case ${index + 1}: ${c.canonical.slice(0, 50)}`, { skip }, () => {
        const args = 'arguments_json' in c ? JSON.parse(c.arguments_json) : c.arguments;
        assert.equal(canonicalArgumentsJson(args), c.canonical);
        assert.equal(argumentsSha256(args), c.sha256);
        // The SDK's own SHA-256 gives what the platform's gives.
        assert.equal(argumentsSha256(args), createHash('sha256').update(c.canonical, 'utf8').digest('hex'));
    });
}

test('argumentsSha256: absent arguments count as the empty object', { skip }, () => {
    assert.equal(argumentsSha256(undefined), receipts.digest_cases[0].sha256);
    assert.equal(argumentsSha256(), receipts.digest_cases[0].sha256);
    // A member without a value is left out, as JSON.stringify leaves it out.
    assert.equal(canonicalArgumentsJson({ b: undefined, a: 1 }), '{"a":1}');
});

test('argumentsSha256: a value with no JSON form gives the digest of "[unserializable]"', { skip }, () => {
    const cycle = { name: 'a' };
    cycle.self = cycle;
    const values = [{ n: Number.NaN }, { n: Number.POSITIVE_INFINITY }, cycle, { at: new Map([[1, 2]]) }, { big: 10n }, { f: () => 1 }, Symbol('s')];
    for (const value of values) {
        assert.equal(canonicalArgumentsJson(value), receipts.unserializable.canonical);
        assert.equal(argumentsSha256(value), receipts.unserializable.sha256);
    }
});

test('the SDK digest agrees with the platform digest for long and multi-byte input', () => {
    for (const text of ['', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'é'.repeat(1000), '日本語 😀 '.repeat(333)]) {
        const canonical = JSON.stringify({ text });
        assert.equal(argumentsSha256({ text }), createHash('sha256').update(canonical, 'utf8').digest('hex'));
    }
});

// ── Tool-call receipts: the request ───────────────────────────────────

test('agents.reportToolCalls sends the body of the vector and returns the recorded count', { skip }, async () => {
    const c = receipts.body_case;
    const { module, calls } = recorded(AgentsModule, [c.answer]);
    const input = c.input.map((r) => toolCallReceipt(camelReceipt(r)));
    const result = await module.reportToolCalls(input);
    assert.equal(result, c.result);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, `${BASE}/orgs/${ORG}/api/v1/agents/me/tool-calls`);
    assert.deepEqual(calls[0].body, c.body);
    // The receipt object has no member for the arguments.
    for (const receipt of input) assert.ok(!('arguments' in receipt));
});

test('a receipt names its action, its task and its trace (linked_case)', { skip }, async () => {
    const c = receipts.linked_case;
    const { module, calls } = recorded(AgentsModule, [{ recorded: c.input.length }]);
    await module.reportToolCalls(c.input.map((r) => toolCallReceipt(camelReceipt(r))));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body, c.body);
});

test('the format errors of a receipt name the member and never its value', async () => {
    const { module, calls } = recorded(AgentsModule, [{ recorded: 1 }]);
    const secret = 'card 4242 4242 4242 4242';
    for (const [member, field] of [['auditId', 'auditId'], ['actionId', 'actionId'], ['taskId', 'taskId'], ['traceparent', 'traceparent'], ['errorCode', 'errorCode']]) {
        const error = await module.reportToolCalls([{ tool: 't', decision: 'allowed', [member]: secret }]).catch((e) => e);
        assert.ok(error instanceof LumoAuthValidationError, `${member}: ${error}`);
        assert.equal(error.issues[0].field, `calls[0].${field}`);
        assert.ok(!error.message.includes('4242'), member);
    }
    // The limits of each format.
    const good = { tool: 't', decision: 'allowed', auditId: '9f2c4e6a8b0d1f35', actionId: 'act_0123456789abcdef01234567', taskId: 'a'.repeat(100), errorCode: 'E_TIMEOUT.net:1-2' };
    await module.reportToolCalls([good]);
    assert.equal(calls.length, 1);
    for (const bad of [{ auditId: '9F2C4E6A8B0D1F35' }, { auditId: '9f2c4e6a8b0d1f3' }, { actionId: 'act_0123456789ABCDEF01234567' }, { actionId: '0123456789abcdef01234567' }, { taskId: 'a'.repeat(101) }, { taskId: '' }, { errorCode: 'e'.repeat(65) }, { errorCode: '' }, { traceparent: 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' }, { traceparent: 12 }]) {
        await assert.rejects(module.reportToolCalls([{ tool: 't', decision: 'allowed', ...bad }]), LumoAuthValidationError, JSON.stringify(bad));
    }
    assert.equal(calls.length, 1);
});

test('a receipt gets its time when it is created, and a plain receipt at the report', async () => {
    const before = Date.now();
    const made = toolCallReceipt({ tool: 'search', decision: 'allowed', arguments: { q: 'x' } });
    assert.ok(made.occurredAt instanceof Date);
    assert.ok(made.occurredAt.getTime() >= before && made.occurredAt.getTime() <= Date.now());
    assert.equal(made.argumentsSha256, argumentsSha256({ q: 'x' }));

    const { module, calls } = recorded(AgentsModule, [{ recorded: 3 }]);
    await module.reportToolCalls([made, { tool: 'a', decision: 'denied' }, { tool: 'b', decision: 'allowed', occurredAt: new Date('2026-12-24T10:00:00.250Z') }]);
    const sent = calls[0].body.calls;
    assert.match(sent[0].occurred_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/);
    assert.equal(Date.parse(sent[0].occurred_at), made.occurredAt.getTime());
    assert.deepEqual(Object.keys(sent[1]).sort(), ['decision', 'occurred_at', 'outcome', 'tool']);
    assert.equal(sent[1].outcome, 'not_run');
    assert.equal(sent[2].occurred_at, '2026-12-24T10:00:00.250Z');
    // No member is sent as null.
    assert.ok(!JSON.stringify(calls[0].body).includes('null'));
});

for (const c of receipts?.invalid_receipts ?? []) {
    test(`reportToolCalls refuses before any request: ${c.why}`, { skip }, async () => {
        const { module, calls } = recorded(AgentsModule, [{ recorded: 1 }]);
        await assert.rejects(module.reportToolCalls([{ tool: 'ok', decision: 'allowed' }, camelReceipt(c.receipt)]), LumoAuthValidationError);
        assert.equal(calls.length, 0);
    });
}

test('reportToolCalls refuses a receipt that carries arguments, a result or an unknown member', async () => {
    const { module, calls } = recorded(AgentsModule, [{ recorded: 1 }]);
    for (const extra of [{ arguments: { card: '4242' } }, { result: 'secret text' }, { note: 'x' }]) {
        const error = await module.reportToolCalls([{ tool: 't', decision: 'allowed', ...extra }]).catch((e) => e);
        assert.ok(error instanceof LumoAuthValidationError, String(error));
        assert.ok(!error.message.includes('4242') && !error.message.includes('secret text'));
    }
    for (const bad of [{ tool: 'x'.repeat(201), decision: 'allowed' }, { tool: 't', decision: 'allowed', durationMs: 1.5 }, { tool: 't', decision: 'allowed', durationMs: 86_400_001 }, { tool: 't', decision: 'expired', outcome: 'failed' }, null, 'receipt']) {
        await assert.rejects(module.reportToolCalls([bad]), LumoAuthValidationError);
    }
    await assert.rejects(module.reportToolCalls('not a list'), LumoAuthValidationError);
    assert.equal(calls.length, 0);
});

test('reportToolCalls: an empty list makes no request, and a long list goes in requests of 50 with one trace id', { skip }, async () => {
    const c = receipts.chunking;
    const empty = recorded(AgentsModule);
    assert.equal(await empty.module.reportToolCalls([]), 0);
    assert.equal(empty.calls.length, 0);

    const { module, calls } = recorded(AgentsModule, c.answers);
    const list = Array.from({ length: c.receipts }, (_, i) => ({ tool: `tool_${i}`, decision: 'allowed', outcome: 'succeeded' }));
    assert.equal(await module.reportToolCalls(list), c.result);
    assert.deepEqual(calls.map((call) => call.body.calls.length), c.requests);
    assert.deepEqual(calls.flatMap((call) => call.body.calls.map((r) => r.tool)), list.map((r) => r.tool), 'in order');
    assert.equal(new Set(calls.map((call) => traceIdOf(call.headers.traceparent))).size, 1);
});

test('reportToolCalls does not retry: an error answer is raised as the usual class', async () => {
    const { module, calls } = recorded(AgentsModule, [{ status: 400, body: { error: 'invalid_request', message: 'Unknown field.' } }]);
    const list = Array.from({ length: 60 }, () => ({ tool: 't', decision: 'allowed' }));
    await assert.rejects(module.reportToolCalls(list), LumoAuthApiError);
    assert.equal(calls.length, 1, 'the second request is not sent after a failure');
});

// ── Usage tracking ────────────────────────────────────────────────────

for (const [index, c] of (usage?.tokens_from_cases ?? []).entries()) {
    test(`tokensFromUsage case ${index + 1}: ${JSON.stringify(c.answer).slice(0, 60)} = ${c.tokens}`, { skip }, () => {
        assert.equal(tokensFromUsage(c.answer), c.tokens);
    });
}

test('tokensFromUsage reads attributes of an object as well as members of a map', () => {
    class Usage {
        get total_tokens() { return 42; }
    }
    class Answer {
        get usage() { return new Usage(); }
    }
    assert.equal(tokensFromUsage(new Answer()), 42);
    assert.equal(tokensFromUsage('text'), 0);
    assert.equal(tokensFromUsage(undefined), 0);
    assert.equal(tokensFromUsage({ usage: { input_tokens: 1.5, output_tokens: 2 } }), 0);
});

/** A tracker with the clock of the test and a server that answers with the given statuses. */
function tracker(enabled = true) {
    const state = { t: 0, requests: [], status: 200 };
    const instance = new UsageTracker({
        enabled,
        now: () => state.t * 1000,
        report: async (sent) => {
            state.requests.push({ tokens: sent.tokens, cost_usd: sent.costUsd });
            if (state.status >= 400) throw new LumoAuthApiError('refused', 'API_ERROR', state.status);
            return { recorded: true, budget: { exhausted: false } };
        },
    });
    return { instance, state };
}

test('usage tracking: the sequence of the vector', { skip }, async () => {
    const { instance, state } = tracker();
    for (const step of usage.sequence.steps) {
        state.t = step.t;
        state.status = step.answer_status ?? 200;
        const before = state.requests.length;
        const track = /^track\((\d+)\)$/.exec(step.call);
        if (track) {
            instance.track(Number(track[1]));
            await instance.idle();
        } else {
            await instance.flush().catch(() => undefined);
        }
        const sent = state.requests.slice(before);
        if (step.request === null) assert.deepEqual(sent, [], `t=${step.t} ${step.call}`);
        else assert.deepEqual(sent, [step.request], `t=${step.t} ${step.call}`);
        assert.equal(instance.pending.tokens, step.pending_tokens, `t=${step.t} ${step.call}`);
    }
    instance.stop();
});

test('usage tracking off: track keeps no total and flush makes no request, but a negative value still throws', async () => {
    const { instance, state } = tracker(false);
    instance.track(5000);
    instance.track({ usage: { total_tokens: 7 } }, 0.5);
    assert.deepEqual(instance.pending, { tokens: 0, costUsd: 0 });
    assert.equal(await instance.flush(), undefined);
    assert.equal(state.requests.length, 0);
    assert.throws(() => instance.track(-1), LumoAuthValidationError);
    assert.throws(() => instance.track(10, -0.1), LumoAuthValidationError);
    assert.throws(() => instance.track(1.5), LumoAuthValidationError);
});

test('usage tracking: 100 000 pending tokens are reported at once, with the cost', async () => {
    const { instance, state } = tracker();
    instance.track(60_000, 0.25);
    instance.track({ usage: { input_tokens: 30_000, output_tokens: 9_999 } }, 0.5);
    await instance.idle();
    assert.equal(state.requests.length, 0);
    instance.track({ tokens: 1, costUsd: 0.25 });
    await instance.idle();
    assert.deepEqual(state.requests, [{ tokens: 100_000, cost_usd: 1 }]);
    assert.deepEqual(instance.pending, { tokens: 0, costUsd: 0 });
    assert.deepEqual(instance.lastResult, { recorded: true, budget: { exhausted: false } });
    instance.stop();
});

test('usage tracking: a failed report never throws from track, is not repeated for 60 seconds, and the total is kept', async () => {
    const { instance, state } = tracker();
    state.status = 503;
    instance.track(100_000);
    await instance.idle();
    assert.equal(state.requests.length, 1);
    assert.equal(instance.pending.tokens, 100_000);
    state.t = 30;
    instance.track(10);
    await instance.idle();
    assert.equal(state.requests.length, 1, 'no second attempt within 60 seconds');
    state.t = 61;
    state.status = 200;
    instance.track(10);
    await instance.idle();
    assert.deepEqual(state.requests[1], { tokens: 100_020, cost_usd: 0 });
    assert.equal(instance.pending.tokens, 0);
    instance.stop();
});

test('usage tracking: a 400 answer drops the total, and flush raises the error', async () => {
    const { instance, state } = tracker();
    instance.track(500);
    state.status = 400;
    await assert.rejects(instance.flush(), LumoAuthApiError);
    assert.equal(instance.pending.tokens, 0);
    state.status = 503;
    instance.track(700);
    await assert.rejects(instance.flush(), LumoAuthApiError);
    assert.equal(instance.pending.tokens, 700, 'kept after another error');
    // flush always tries, also inside the 60 seconds.
    state.status = 200;
    assert.deepEqual(await instance.flush(), { recorded: true, budget: { exhausted: false } });
    assert.equal(state.requests.length, 3);
    // Nothing pending: no request with tokens 0 and cost 0.
    instance.track(0);
    instance.track({ choices: [] });
    assert.equal(await instance.flush(), undefined);
    assert.equal(state.requests.length, 3);
    instance.stop();
});

test('usage tracking keeps numbers only, never the answer', () => {
    const { instance } = tracker();
    const answer = { usage: { total_tokens: 12 }, choices: [{ message: { content: 'PROMPT TEXT' } }] };
    instance.track(answer);
    assert.ok(!inspect(instance, { depth: 6 }).includes('PROMPT TEXT'));
    instance.stop();
});

// ── A parent task ─────────────────────────────────────────────────────

test('jit.createTask sends parent_task_id when a parent is given, and returns it', async () => {
    const { module, calls } = recorded(JitModule, [{ task_id: 'task_child', status: 'active', parent_task_id: 'task_parent' }]);
    const task = await module.createTask({ name: 'summarize', parentTaskId: 'task_parent' });
    assert.equal(calls[0].url, `${BASE}/orgs/${ORG}/api/v1/jit/task`);
    assert.equal(calls[0].body.parent_task_id, 'task_parent');
    assert.equal(task.taskId, 'task_child');
    assert.equal(task.parentTaskId, 'task_parent');

    const alone = recorded(JitModule, [{ task_id: 'task_1', status: 'active' }]);
    const root = await alone.module.createTask({ name: 'export' });
    assert.ok(!('parent_task_id' in alone.calls[0].body));
    assert.equal(root.parentTaskId, null);

    for (const bad of ['', 5, {}]) {
        await assert.rejects(alone.module.createTask({ name: 'x', parentTaskId: bad }), LumoAuthValidationError);
    }
    assert.equal(alone.calls.length, 1);
});

// ── Transaction tokens ────────────────────────────────────────────────

function authRecording(answers, config = {}) {
    const calls = [];
    let index = 0;
    const auth = new AuthModule({
        baseUrl: BASE,
        orgId: ORG,
        clientId: 'gateway-client',
        fetch: async (url, init = {}) => {
            calls.push({ url: String(url), headers: { ...(init.headers ?? {}) }, form: Object.fromEntries(new URLSearchParams(String(init.body))) });
            const step = answers[Math.min(index++, answers.length - 1)];
            return new Response(JSON.stringify(step.body ?? step), { status: step.status ?? 200, headers: { 'Content-Type': 'application/json', ...(step.headers ?? {}) } });
        },
        ...config,
    });
    return { auth, calls };
}
const SECRET = { method: 'client_secret_post', clientSecret: 'APP_SECRET' };
const withClient = (form) => ({ ...form, client_id: 'gateway-client', client_secret: 'APP_SECRET' });

test('the transaction token constants are the values of the vector', { skip }, () => {
    assert.equal(TRANSACTION_TOKEN.TOKEN_TYPE, txn.constants.token_type.value);
    assert.equal(TRANSACTION_TOKEN.TYP, txn.constants.typ.value);
    assert.equal(TRANSACTION_TOKEN.AUDIENCE_SUFFIX, txn.constants.audience_suffix.value);
});

test('auth.requestTransactionToken sends the form of the vector and returns the token', { skip }, async () => {
    const c = txn.cases.request;
    const { auth, calls } = authRecording([c.answer]);
    const result = await auth.requestTransactionToken(c.input.subject_token, { purpose: c.input.purpose, scopes: c.input.scope, clientAuth: SECRET });
    assert.equal(calls[0].url, `${BASE}/orgs/${ORG}/api/v1/oauth/token`);
    assert.deepEqual(calls[0].form, withClient(c.form));
    assert.deepEqual(JSON.parse(calls[0].form.azd), { scope: 'calendar:read' });
    assert.deepEqual({ token: result.token, expires_in: result.expiresIn, issued_token_type: result.issuedTokenType }, c.result);
    // The token is in no text form of the result.
    assert.ok(!inspect(result).includes(c.answer.access_token));
    // It is never sent in an Authorization header.
    assert.equal(calls[0].headers.Authorization, undefined);
});

test('auth.requestTransactionToken: the smallest form, two scopes, and the other subject token types', { skip }, async () => {
    const minimal = authRecording([txn.cases.request.answer]);
    await minimal.auth.requestTransactionToken(txn.cases.request_minimal.input.subject_token, { clientAuth: SECRET });
    assert.deepEqual(minimal.calls[0].form, withClient(txn.cases.request_minimal.form));
    for (const never of ['resource', 'audience', 'actor_token', 'scope', 'requested_token_lifetime', 'purpose', 'azd']) {
        assert.ok(!(never in minimal.calls[0].form), never);
    }

    const two = authRecording([txn.cases.request.answer]);
    await two.auth.requestTransactionToken('USER_ACCESS_TOKEN', { scopes: txn.cases.request_two_scopes.input.scope, clientAuth: SECRET });
    assert.deepEqual(JSON.parse(two.calls[0].form.azd), txn.cases.request_two_scopes.azd);

    const idToken = authRecording([txn.cases.request.answer]);
    await idToken.auth.requestTransactionToken('ID.TOKEN', { subjectTokenType: TOKEN_TYPES.ID_TOKEN, clientAuth: SECRET });
    assert.equal(idToken.calls[0].form.subject_token_type, 'urn:ietf:params:oauth:token-type:id_token');
});

test('auth.requestTransactionToken refuses bad input before any request', async () => {
    const { auth, calls } = authRecording([{}]);
    await assert.rejects(auth.requestTransactionToken('', { clientAuth: SECRET }), LumoAuthValidationError);
    await assert.rejects(auth.requestTransactionToken('T', { subjectTokenType: TOKEN_TYPES.REFRESH_TOKEN, clientAuth: SECRET }), LumoAuthValidationError);
    for (const purpose of ['', 'two words', 'x'.repeat(65), 'tab\there', 'ünï']) {
        await assert.rejects(auth.requestTransactionToken('T', { purpose, clientAuth: SECRET }), LumoAuthValidationError, JSON.stringify(purpose));
    }
    assert.equal(calls.length, 0);
});

test('auth.requestTransactionToken: an answer of another token type is not a transaction token', { skip }, async () => {
    const wrong = authRecording([txn.cases.wrong_issued_type.answer]);
    const error = await wrong.auth.requestTransactionToken('USER_ACCESS_TOKEN', { clientAuth: SECRET }).catch((e) => e);
    assert.ok(error instanceof LumoAuthValidationError);
    assert.ok(!`${error.message} ${inspect(error)}`.includes('SOME.ACCESS.TOKEN'));
    const none = authRecording([{ issued_token_type: txn.constants.token_type.value, expires_in: 300 }]);
    await assert.rejects(none.auth.requestTransactionToken('USER_ACCESS_TOKEN', { clientAuth: SECRET }), LumoAuthValidationError);
    const refused = authRecording([{ status: 400, body: { error: 'invalid_scope', error_description: 'The subject token does not hold mail:send.' } }]);
    await assert.rejects(refused.auth.requestTransactionToken('USER_ACCESS_TOKEN', { scopes: ['mail:send'], clientAuth: SECRET }), (err) => err instanceof LumoAuthApiError && err.statusCode === 400);
});

// ── Identity assertions (ID-JAG) ──────────────────────────────────────

test('the identity assertion constants are the values of the vector', { skip }, () => {
    assert.equal(IDENTITY_ASSERTION.TOKEN_TYPE, idJag.constants.token_type.value);
    assert.equal(IDENTITY_ASSERTION.ASSERTION_TYPE, idJag.constants.assertion_type.value);
    assert.equal(IDENTITY_ASSERTION.GRANT_TYPE, idJag.constants.grant_type.value);
    assert.equal(IDENTITY_ASSERTION.GRANT_PROFILE, idJag.constants.grant_profile.value);
});

test('auth.requestIdentityAssertion sends the form of the vector and returns the assertion', { skip }, async () => {
    const c = idJag.cases.request;
    const { auth, calls } = authRecording([c.answer]);
    const result = await auth.requestIdentityAssertion(c.input.id_token, c.input.audience, { scopes: c.input.scope, clientAuth: SECRET });
    assert.equal(calls[0].url, `${BASE}/orgs/${ORG}/api/v1/oauth/token`);
    assert.deepEqual(calls[0].form, withClient(c.form));
    assert.deepEqual({ assertion: result.assertion, expires_in: result.expiresIn, scope: result.scope, audience: result.audience }, c.result);
    assert.ok(!inspect(result).includes(c.answer.access_token));
    assert.equal(calls[0].headers.Authorization, undefined);

    const r = idJag.cases.request_with_resource;
    const second = authRecording([c.answer]);
    await second.auth.requestIdentityAssertion(r.input.id_token, r.input.audience, { resource: r.input.resource, clientAuth: SECRET });
    assert.deepEqual(second.calls[0].form, withClient(r.form));
    assert.equal(second.calls[0].form.audience, 'https://auth.wiki-app.example.com/', 'the trailing slash is kept');
});

test('auth.requestIdentityAssertion: an answer of another token type is refused', { skip }, async () => {
    const { auth } = authRecording([idJag.cases.request_wrong_issued_type.answer]);
    const error = await auth.requestIdentityAssertion('USER.ID.TOKEN', 'https://auth.wiki-app.example.com', { clientAuth: SECRET }).catch((e) => e);
    assert.ok(error instanceof LumoAuthValidationError);
    assert.ok(!`${error.message} ${inspect(error)}`.includes('SOME.ACCESS.TOKEN'));
});

test('auth.redeemIdentityAssertion sends the form of the vector and returns the token answer', { skip }, async () => {
    const c = idJag.cases.redeem;
    const { auth, calls } = authRecording([c.answer]);
    const tokens = await auth.redeemIdentityAssertion(c.input.assertion, { clientAuth: SECRET });
    assert.deepEqual(calls[0].form, withClient(c.form));
    for (const never of ['resource', 'audience', 'scope']) assert.ok(!(never in calls[0].form), never);
    assert.equal(tokens.access_token, c.result.access_token);
    assert.equal(tokens.token_type, c.result.token_type);
    assert.equal(tokens.expires_in, c.result.expires_in);
    assert.equal(tokens.scope, c.result.scope);
    assert.equal(tokens.refresh_token ?? null, c.result.refresh_token);

    const n = idJag.cases.redeem_narrowed;
    const narrowed = authRecording([c.answer]);
    await narrowed.auth.redeemIdentityAssertion(n.input.assertion, { scopes: n.input.scope, clientAuth: SECRET });
    assert.deepEqual(narrowed.calls[0].form, withClient(n.form));
});

test('auth.redeemIdentityAssertion with a DPoP signer sends a proof and retries once on use_dpop_nonce with the same assertion', async () => {
    const proofs = [];
    const dpop = { createProof: async (request) => { proofs.push(request); return `proof-${proofs.length}`; } };
    const { auth, calls } = authRecording([
        { status: 400, body: { error: 'use_dpop_nonce' }, headers: { 'DPoP-Nonce': 'nonce-1' } },
        { access_token: 'ACCESS.TOKEN.VALUE', token_type: 'DPoP', expires_in: 3600 },
    ]);
    const tokens = await auth.redeemIdentityAssertion('ID.JAG.VALUE', { clientAuth: SECRET, dpop });
    assert.equal(tokens.token_type, 'DPoP');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].form.assertion, 'ID.JAG.VALUE');
    assert.equal(calls[1].form.assertion, 'ID.JAG.VALUE');
    assert.equal(calls[0].headers.DPoP, 'proof-1');
    assert.equal(calls[1].headers.DPoP, 'proof-2');
    assert.equal(proofs[1].nonce, 'nonce-1');

    // Any other error answer is not retried: an assertion is single-use.
    const refused = authRecording([{ status: 400, body: { error: 'invalid_grant' } }]);
    await assert.rejects(refused.auth.redeemIdentityAssertion('ID.JAG.VALUE', { clientAuth: SECRET }), LumoAuthApiError);
    assert.equal(refused.calls.length, 1);
});

for (const c of idJag?.invalid_inputs ?? []) {
    test(`ID-JAG ${c.call} refuses before any request: ${c.why}`, { skip }, async () => {
        const { auth, calls } = authRecording([{}]);
        const call = c.call === 'request'
            ? auth.requestIdentityAssertion(c.input.id_token, c.input.audience, { clientAuth: SECRET })
            : auth.redeemIdentityAssertion(c.input.assertion, { clientAuth: SECRET });
        await assert.rejects(call, LumoAuthValidationError);
        assert.equal(calls.length, 0);
    });
}

test('both ID-JAG calls need a client credential: a configuration error before any request', async () => {
    const { auth, calls } = authRecording([{}]);
    await assert.rejects(auth.requestIdentityAssertion('USER.ID.TOKEN', 'https://auth.wiki-app.example.com'), LumoAuthConfigError);
    await assert.rejects(auth.redeemIdentityAssertion('ID.JAG.VALUE'), LumoAuthConfigError);
    await assert.rejects(auth.redeemIdentityAssertion('ID.JAG.VALUE', { clientAuth: { method: 'none' } }), LumoAuthConfigError);
    assert.equal(calls.length, 0);
});
