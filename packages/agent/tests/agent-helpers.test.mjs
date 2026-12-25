// The LumoAgent helpers that the contract added: tool-call receipts, usage
// tracking, user authorization (agent-initiated CIBA), transaction tokens and
// their verification.
// The cases come from sdk-contract/vectors/{tool-call-receipts,
// usage-tracking,agent-ciba,transaction-tokens}.json.
//
// Skips the vector cases when the contract is not checked out next to sdk-js
// (LUMO_SDK_CONTRACT overrides the location).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createSign, generateKeyPairSync } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { inspect } from 'node:util';

import {
    AccessTokenError,
    ClientAssertionSigner,
    DpopProofSigner,
    LumoAgent,
    LumoAuthApiError,
    LumoAuthApprovalDeniedError,
    LumoAuthApprovalTimeoutError,
    LumoAuthConfigError,
    LumoAuthNetworkError,
    LumoAuthValidationError,
    TRANSACTION_TOKEN,
    argumentsSha256,
    toolCallReceipt,
    tokensFromUsage,
    traceIdOf,
    verifyAccessToken,
    verifyTransactionToken,
} from '../dist/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = [process.env.LUMO_SDK_CONTRACT, resolve(HERE, '../../../../sdk-contract')]
    .filter(Boolean)
    .find((d) => existsSync(resolve(d, 'vectors/agent-ciba.json')));
const skip = !CONTRACT && 'sdk-contract not found';
const load = (name) => (CONTRACT ? JSON.parse(readFileSync(resolve(CONTRACT, `vectors/${name}.json`), 'utf8')) : null);
const receipts = load('tool-call-receipts');
const usage = load('usage-tracking');
const ciba = load('agent-ciba');
const txn = load('transaction-tokens');

// The environment of the developer's machine must not reach these tests.
for (const name of Object.keys(process.env)) {
    if (/^(LUMOAUTH_|LUMO_|AGENT_)/.test(name)) delete process.env[name];
}

const BASE = 'https://app.lumoauth.dev';
const ORG = 'acme';
const TOKEN_URL = `${BASE}/orgs/${ORG}/api/v1/oauth/token`;
const BC_URL = `${BASE}/orgs/${ORG}/api/v1/oauth/bc-authorize`;
const CIBA_GRANT = 'urn:openid:params:grant-type:ciba';

function jsonResponse(body, status = 200, headers = {}) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

/**
 * An agent whose LumoAuth answers from `answer(url, call)`; the default
 * answers the token request of the sign-in and returns `{}` elsewhere.
 */
function agentRecording(options = {}, answer) {
    const calls = [];
    const agent = new LumoAgent({
        baseUrl: BASE,
        orgId: ORG,
        ...(options.apiKey || options.privateKey ? {} : { clientId: 'agt_report_bot', clientSecret: 'AGENT_SECRET' }),
        fetch: async (url, init = {}) => {
            const headers = init.headers instanceof Headers ? Object.fromEntries(init.headers) : { ...(init.headers ?? {}) };
            const text = init.body === undefined ? undefined : String(init.body);
            const isForm = /x-www-form-urlencoded/.test(headers['Content-Type'] ?? headers['content-type'] ?? '') || init.body instanceof URLSearchParams;
            const call = {
                url: String(url),
                method: init.method,
                headers,
                form: isForm ? Object.fromEntries(new URLSearchParams(text)) : undefined,
                body: !isForm && text ? JSON.parse(text) : undefined,
            };
            calls.push(call);
            const custom = await answer?.(call.url, call, calls);
            if (custom) return custom;
            if (call.url === TOKEN_URL && call.form?.grant_type === 'client_credentials') {
                return jsonResponse({ access_token: 'AGENT_ACCESS_TOKEN', token_type: 'Bearer', expires_in: 3600 });
            }
            return jsonResponse({});
        },
        ...options,
    });
    const after = () => calls.filter((c) => !(c.url === TOKEN_URL && c.form?.grant_type === 'client_credentials'));
    return { agent, calls, after };
}

const header = (call, name) => Object.entries(call.headers).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];

// ── Tool-call receipts ────────────────────────────────────────────────

test('LumoAgent.reportToolCalls sends the receipts with the agent token and returns the recorded count', { skip }, async () => {
    const c = receipts.body_case;
    const { agent, after } = agentRecording({}, (url) => (url.endsWith('/agents/me/tool-calls') ? jsonResponse(c.answer) : undefined));
    const list = c.input.map((r) =>
        toolCallReceipt({
            tool: r.tool, serverId: r.server_id, decision: r.decision, outcome: r.outcome, durationMs: r.duration_ms,
            arguments: r.arguments, auditId: r.audit_id, occurredAt: r.occurred_at,
        }),
    );
    assert.equal(await agent.reportToolCalls(list), c.result);
    const [call] = after();
    assert.equal(call.url, `${BASE}/orgs/${ORG}/api/v1/agents/me/tool-calls`);
    assert.deepEqual(call.body, c.body);
    assert.equal(header(call, 'Authorization'), 'Bearer AGENT_ACCESS_TOKEN');
    // The arguments are in no request: only their digest.
    assert.ok(!JSON.stringify(call.body).includes('acme/api'));
    assert.equal(call.body.calls[0].arguments_sha256, argumentsSha256(c.input[0].arguments));
});

test('LumoAgent.reportToolCalls: 120 receipts go in three requests with one trace id; an empty list makes none', { skip }, async () => {
    let n = 0;
    const { agent, after, calls } = agentRecording({}, (url) => (url.endsWith('/agents/me/tool-calls') ? jsonResponse(receipts.chunking.answers[n++]) : undefined));
    assert.equal(await agent.reportToolCalls([]), 0);
    assert.equal(calls.length, 0, 'not even a sign-in');
    const list = Array.from({ length: receipts.chunking.receipts }, (_, i) => ({ tool: `t${i}`, decision: 'allowed' }));
    assert.equal(await agent.reportToolCalls(list), receipts.chunking.result);
    assert.deepEqual(after().map((call) => call.body.calls.length), receipts.chunking.requests);
    assert.equal(new Set(after().map((call) => traceIdOf(header(call, 'traceparent')))).size, 1);
    await assert.rejects(agent.reportToolCalls([{ tool: '', decision: 'allowed' }]), LumoAuthValidationError);
});

// ── Usage tracking ────────────────────────────────────────────────────

const usageAnswer = (url) => (url.endsWith('/agents/me/usage') ? jsonResponse({ recorded: true, budget: { exhausted: true, reason: 'tokens' } }) : undefined);

test('trackUsage is off by default: nothing is kept and no request is made', async () => {
    const { agent, calls } = agentRecording({}, usageAnswer);
    agent.trackUsage(5000);
    agent.trackUsage({ usage: { total_tokens: 1234 } }, 0.01);
    assert.deepEqual(agent.pendingUsage, { tokens: 0, costUsd: 0 });
    assert.equal(await agent.flushUsage(), undefined);
    assert.equal(calls.length, 0);
    // A mistake still shows in development.
    assert.throws(() => agent.trackUsage(-1), LumoAuthValidationError);
    assert.throws(() => agent.trackUsage(1, -0.5), LumoAuthValidationError);
});

test('trackUsage with reportUsage: true adds up counts, costs and model answers, and flushUsage reports them', async () => {
    const { agent, after } = agentRecording({ reportUsage: true }, usageAnswer);
    agent.trackUsage(1000);
    agent.trackUsage(200, 0.004);
    agent.trackUsage({ usage: { input_tokens: 900, output_tokens: 120 } });
    agent.trackUsage({ tokens: 30, costUsd: 0.001 });
    assert.equal(agent.pendingUsage.tokens, 2250);
    assert.equal(after().length, 0, 'track makes no request before a threshold');
    assert.equal(agent.reportedBudget, null);

    const answer = await agent.flushUsage();
    assert.equal(answer.budget.exhausted, true);
    const [call] = after();
    assert.equal(call.url, `${BASE}/orgs/${ORG}/api/v1/agents/me/usage`);
    assert.deepEqual(Object.keys(call.body).sort(), ['cost_usd', 'tokens']);
    assert.equal(call.body.tokens, 2250);
    assert.ok(Math.abs(call.body.cost_usd - 0.005) < 1e-9);
    assert.deepEqual(agent.pendingUsage, { tokens: 0, costUsd: 0 });
    // The spent budget of the answer can be read.
    assert.equal(agent.reportedBudget.exhausted, true);
    // Nothing pending: no second request.
    assert.equal(await agent.flushUsage(), undefined);
    assert.equal(after().length, 1);
});

test('trackUsage reports by itself at 100 000 tokens and never throws for a failed report', async () => {
    let status = 503;
    const { agent, after } = agentRecording({ reportUsage: true }, (url) =>
        url.endsWith('/agents/me/usage') ? (status === 200 ? jsonResponse({ recorded: true, budget: { exhausted: false } }) : jsonResponse({ error: 'unavailable' }, status)) : undefined,
    );
    agent.trackUsage(100_000);
    for (let i = 0; i < 50 && after().length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(after().length, 1);
    assert.equal(agent.pendingUsage.tokens, 100_000, 'the total is kept after a failed report');
    status = 200;
    await agent.flushUsage();
    assert.equal(after()[1].body.tokens, 100_000);
    assert.equal(agent.pendingUsage.tokens, 0);
});

for (const value of usage?.switch.env_values_on ?? []) {
    test(`LUMOAUTH_REPORT_USAGE=${JSON.stringify(value)} switches tracking on`, { skip }, () => {
        process.env.LUMOAUTH_REPORT_USAGE = value;
        try {
            const { agent } = agentRecording();
            agent.trackUsage(10);
            assert.equal(agent.pendingUsage.tokens, 10);
            // The option wins over the environment.
            const off = agentRecording({ reportUsage: false }).agent;
            off.trackUsage(10);
            assert.equal(off.pendingUsage.tokens, 0);
        } finally {
            delete process.env.LUMOAUTH_REPORT_USAGE;
        }
    });
}
for (const value of usage?.switch.env_values_off ?? []) {
    test(`LUMOAUTH_REPORT_USAGE=${JSON.stringify(value)} leaves tracking off`, { skip }, () => {
        process.env.LUMOAUTH_REPORT_USAGE = value;
        try {
            const { agent } = agentRecording();
            agent.trackUsage(10);
            assert.equal(agent.pendingUsage.tokens, 0);
        } finally {
            delete process.env.LUMOAUTH_REPORT_USAGE;
        }
    });
}

test('tokensFromUsage is exported from @lumoauth/agent', () => {
    assert.equal(tokensFromUsage({ usage: { prompt_tokens: 50, completion_tokens: 7 } }), 57);
});

// ── User authorization (agent-initiated CIBA) ─────────────────────────

const camelStart = (input) => ({
    ...(input.login_hint !== undefined && input.login_hint !== null ? { loginHint: input.login_hint } : {}),
    ...(input.id_token_hint !== undefined && input.id_token_hint !== null ? { idTokenHint: input.id_token_hint } : {}),
    authorizationDetails: input.authorization_details,
    bindingMessage: input.binding_message,
    requestedExpiry: input.requested_expiry,
    requestedTtl: input.requested_ttl,
});
const DETAILS = { type: 'email_access', actions: ['send'], identifier: 'board@acme.com' };

test('startUserAuthorization sends the form of the vector with the agent token', { skip }, async () => {
    const c = ciba.start_case;
    const { agent, after } = agentRecording({}, (url) => (url === BC_URL ? jsonResponse(c.answer) : undefined));
    const result = await agent.startUserAuthorization(camelStart(c.input));
    assert.deepEqual({ auth_req_id: result.authReqId, expires_in: result.expiresIn, interval: result.interval }, c.result);
    const [call] = after();
    assert.equal(call.url, BC_URL);
    assert.equal(header(call, 'Authorization'), c.authorization_header);
    const { authorization_details: sentDetails, ...rest } = call.form;
    const { authorization_details: wantDetails, ...wantRest } = c.form;
    assert.deepEqual(rest, wantRest);
    assert.deepEqual(JSON.parse(sentDetails), JSON.parse(wantDetails));
    for (const never of ['client_id', 'client_secret', 'agent_id', 'scope']) assert.ok(!(never in call.form), never);
});

test('startUserAuthorization: the smallest form, the defaults of the answer, and a list with one object', async () => {
    const { agent, after } = agentRecording({}, (url) => (url === BC_URL ? jsonResponse({ auth_req_id: 'req-1' }) : undefined));
    const result = await agent.startUserAuthorization({ idTokenHint: 'ID.TOKEN', authorizationDetails: [DETAILS] });
    assert.deepEqual(result, { authReqId: 'req-1', expiresIn: 300, interval: 5 });
    assert.deepEqual(Object.keys(after()[0].form).sort(), ['authorization_details', 'id_token_hint']);

    const none = agentRecording({}, (url) => (url === BC_URL ? jsonResponse({ expires_in: 300 }) : undefined));
    await assert.rejects(none.agent.startUserAuthorization({ loginHint: 'ada@acme.com', authorizationDetails: DETAILS }), LumoAuthValidationError);
    const refused = agentRecording({}, (url) => (url === BC_URL ? jsonResponse({ error: 'unknown_user_id' }, 400) : undefined));
    await assert.rejects(refused.agent.startUserAuthorization({ loginHint: 'nobody@acme.com', authorizationDetails: DETAILS }), LumoAuthApiError);
});

for (const c of ciba?.invalid_start_inputs ?? []) {
    test(`startUserAuthorization refuses before any request: ${c.why}`, { skip }, async () => {
        const { agent, calls } = agentRecording();
        const input = camelStart({ authorization_details: DETAILS, ...c });
        await assert.rejects(agent.startUserAuthorization(input), LumoAuthValidationError);
        await assert.rejects(agent.requireUserAuthorization(input), LumoAuthValidationError);
        assert.equal(calls.length, 0);
    });
}

test('startUserAuthorization refuses a binding message of more than 255 characters', async () => {
    const { agent, calls } = agentRecording();
    await assert.rejects(agent.startUserAuthorization({ loginHint: 'ada@acme.com', authorizationDetails: DETAILS, bindingMessage: 'x'.repeat(256) }), LumoAuthValidationError);
    await assert.rejects(agent.startUserAuthorization({ loginHint: 'ada@acme.com', authorizationDetails: DETAILS, requestedExpiry: -5 }), LumoAuthValidationError);
    assert.equal(calls.length, 0);
});

test('startUserAuthorization of a DPoP agent sends a proof that carries ath', async () => {
    const { agent, after } = agentRecording({ dpop: DpopProofSigner.generate('ES256') }, (url, call) => {
        if (url === TOKEN_URL && call.form?.grant_type === 'client_credentials') return jsonResponse({ access_token: 'BOUND_TOKEN', token_type: 'DPoP', expires_in: 3600 });
        return url === BC_URL ? jsonResponse({ auth_req_id: 'req-1' }) : undefined;
    });
    await agent.startUserAuthorization({ loginHint: 'ada@acme.com', authorizationDetails: DETAILS });
    const [call] = after();
    assert.equal(header(call, 'Authorization'), 'DPoP BOUND_TOKEN');
    const proof = JSON.parse(Buffer.from(header(call, 'DPoP').split('.')[1], 'base64url').toString());
    assert.equal(proof.htu, BC_URL);
    assert.equal(proof.htm, 'POST');
    assert.ok(typeof proof.ath === 'string' && proof.ath.length > 20);
});

test('pollUserAuthorization authenticates as the agent: the forms of the vector', { skip }, async () => {
    const forms = Object.fromEntries(ciba.poll_forms.map((f) => [f.credential, f]));
    const tokenAnswer = ciba.poll_cases.find((c) => c.status === 200 && c.body.access_token).body;
    const poll = (url, call) => (url === TOKEN_URL && call.form?.grant_type === CIBA_GRANT ? jsonResponse(tokenAnswer) : undefined);

    // A client secret.
    const secret = agentRecording({}, poll);
    await secret.agent.pollUserAuthorization('9d1c5f2e6b');
    assert.deepEqual(secret.calls[0].form, forms.client_secret.form);
    assert.equal(header(secret.calls[0], 'Authorization'), undefined);
    assert.equal(secret.calls.length, 1, 'the poll needs no sign-in');

    // A private key, with a DPoP signer.
    const signer = ClientAssertionSigner.generate();
    const key = agentRecording({ clientId: 'agt_report_bot', privateKey: signer, dpop: DpopProofSigner.generate('ES256') }, poll);
    await key.agent.pollUserAuthorization('9d1c5f2e6b');
    await key.agent.pollUserAuthorization('9d1c5f2e6b');
    const { client_assertion: first, ...rest } = key.calls[0].form;
    const { client_assertion: _placeholder, ...want } = forms.private_key_jwt.form;
    assert.deepEqual(rest, want);
    assert.equal(first.split('.').length, 3);
    assert.notEqual(key.calls[1].form.client_assertion, first, 'a new assertion for each request');
    assert.equal(header(key.calls[0], 'Authorization'), undefined);
    const proof = JSON.parse(Buffer.from(header(key.calls[0], 'DPoP').split('.')[1], 'base64url').toString());
    assert.equal(proof.htu, TOKEN_URL);

    // An API key: the key is the client_id.
    const apiKey = agentRecording({ apiKey: 'agk_3f0c9a' }, poll);
    await apiKey.agent.pollUserAuthorization('9d1c5f2e6b');
    assert.deepEqual(apiKey.calls[0].form, forms.api_key.form);
    assert.equal(header(apiKey.calls[0], 'Authorization'), undefined);
});

test('an API-key agent starts a request with its key as the bearer credential, and makes no token request', async () => {
    const { agent, calls } = agentRecording({ apiKey: 'agk_3f0c9a' }, (url) => (url === BC_URL ? jsonResponse({ auth_req_id: 'req-1' }) : undefined));
    await agent.startUserAuthorization({ loginHint: 'ada@acme.com', authorizationDetails: DETAILS });
    assert.equal(calls.length, 1);
    assert.equal(header(calls[0], 'Authorization'), 'Bearer agk_3f0c9a');
    assert.ok(!inspect(agent, { depth: 4 }).includes('agk_3f0c9a'), 'the key is in no debug form of the agent');
});

for (const c of ciba?.poll_cases ?? []) {
    test(`pollUserAuthorization: ${c.status} ${c.body.error ?? Object.keys(c.body).join(',')}: ${c.poll}`, { skip }, async () => {
        const { agent, calls } = agentRecording({}, (url, call) => (call.form?.grant_type === CIBA_GRANT ? jsonResponse(c.body, c.status) : undefined));
        const outcome = await agent.pollUserAuthorization('9d1c5f2e6b').then((value) => ({ value }), (error) => ({ error }));
        assert.equal(calls.length, 1);
        if (c.poll === 'pending') {
            assert.deepEqual(outcome.value, { status: 'pending', slowDown: false, description: c.body.error_description });
        } else if (c.poll === 'pending (slow_down)') {
            assert.deepEqual(outcome.value, { status: 'pending', slowDown: true, description: null });
        } else if (c.poll === 'the token answer') {
            assert.equal(outcome.value.status, 'approved');
            const t = outcome.value.token;
            assert.deepEqual(
                { access_token: t.accessToken, token_type: t.tokenType, expires_in: t.expiresIn, authorization_details: t.authorizationDetails, jit_request_id: t.jitRequestId, task_id: t.taskId },
                c.body,
            );
            assert.ok(!('refreshToken' in t));
            assert.ok(!inspect(outcome.value, { depth: 5 }).includes(c.body.access_token), 'the token is in no debug form');
        } else {
            const name = /raise (\w+)/.exec(c.poll)[1];
            const classes = { LumoAuthApprovalDeniedError, LumoAuthApprovalTimeoutError, LumoAuthApiError, LumoAuthValidationError };
            assert.ok(outcome.error instanceof classes[name], `${name}: ${outcome.error}`);
        }
    });
}

function instantClock() {
    let t = 0;
    const waits = [];
    return { waits, now: () => t, sleep: async (ms) => { waits.push(ms / 1000); t += ms; } };
}

test('requireUserAuthorization: starts, waits, polls and returns only the token; one trace id; the progress text reaches the caller', { skip }, async () => {
    const tokenAnswer = ciba.poll_cases.find((c) => c.status === 200 && c.body.access_token).body;
    const steps = [ciba.poll_cases[0], ciba.poll_cases[1], { status: 400, body: { error: 'authorization_pending', error_description: 'Waiting for a reviewer.' } }, { status: 200, body: tokenAnswer }];
    let n = 0;
    const { agent, after } = agentRecording({}, (url, call) => {
        if (url === BC_URL) return jsonResponse(ciba.start_case.answer);
        if (call.form?.grant_type === CIBA_GRANT) { const step = steps[n++]; return jsonResponse(step.body, step.status); }
        return undefined;
    });
    const clock = instantClock();
    const seen = [];
    const token = await agent.requireUserAuthorization(camelStart(ciba.start_case.input), { onPending: (state) => seen.push(state), now: clock.now, sleep: clock.sleep });
    assert.equal(token.accessToken, tokenAnswer.access_token);
    assert.equal(token.jitRequestId, tokenAnswer.jit_request_id);
    assert.equal(token.taskId, tokenAnswer.task_id);
    assert.deepEqual(token.authorizationDetails, tokenAnswer.authorization_details);
    const requests = after();
    assert.equal(requests.length, 5);
    assert.equal(n, 4, 'no poll after the token answer');
    assert.equal(new Set(requests.map((call) => traceIdOf(header(call, 'traceparent')))).size, 1);
    // The interval, and 5 seconds more after slow_down.
    assert.deepEqual(clock.waits.slice(0, 4), [5, 5, 10, 10]);
    assert.deepEqual(seen.map((s) => s.description), ['Waiting for the user.', undefined, 'Waiting for a reviewer.']);
    assert.deepEqual(seen.map((s) => s.slowDown), [false, true, false]);
});

for (const c of (ciba?.poll_cases ?? []).filter((x) => /^raise/.test(x.require))) {
    test(`requireUserAuthorization: ${c.status} ${c.body.error ?? 'no token'}: ${c.require}`, { skip }, async () => {
        const { agent } = agentRecording({}, (url, call) => {
            if (url === BC_URL) return jsonResponse(ciba.start_case.answer);
            return call.form?.grant_type === CIBA_GRANT ? jsonResponse(c.body, c.status) : undefined;
        });
        const clock = instantClock();
        const name = /raise (\w+)/.exec(c.require)[1];
        const classes = { LumoAuthApprovalDeniedError, LumoAuthApprovalTimeoutError, LumoAuthApiError, LumoAuthValidationError };
        await assert.rejects(agent.requireUserAuthorization(camelStart(ciba.start_case.input), { now: clock.now, sleep: clock.sleep }), classes[name]);
    });
}

test('requireUserAuthorization: nobody answers before expires_in: a timeout; a transport error: a network error', async () => {
    const pending = agentRecording({}, (url, call) => {
        if (url === BC_URL) return jsonResponse({ auth_req_id: 'req-1', expires_in: 60, interval: 5 });
        return call.form?.grant_type === CIBA_GRANT ? jsonResponse({ error: 'authorization_pending' }, 400) : undefined;
    });
    const clock = instantClock();
    await assert.rejects(pending.agent.requireUserAuthorization({ loginHint: 'ada@acme.com', authorizationDetails: DETAILS }, { now: clock.now, sleep: clock.sleep }), LumoAuthApprovalTimeoutError);
    assert.ok(clock.waits.reduce((a, b) => a + b, 0) <= 60);

    const broken = agentRecording({}, (url, call) => {
        if (url === BC_URL) return jsonResponse({ auth_req_id: 'req-1' });
        if (call.form?.grant_type === CIBA_GRANT) throw new TypeError('fetch failed');
        return undefined;
    });
    const c2 = instantClock();
    await assert.rejects(broken.agent.requireUserAuthorization({ loginHint: 'ada@acme.com', authorizationDetails: DETAILS }, { now: c2.now, sleep: c2.sleep }), LumoAuthNetworkError);
});

// ── Transaction tokens ────────────────────────────────────────────────

test('LumoAgent.requestTransactionToken sends the form of the vector, authenticated as the agent', { skip }, async () => {
    const c = txn.cases.request;
    const { agent, calls } = agentRecording({}, (url, call) => (call.form?.requested_token_type === TRANSACTION_TOKEN.TOKEN_TYPE ? jsonResponse(c.answer) : undefined));
    const result = await agent.requestTransactionToken(c.input.subject_token, { purpose: c.input.purpose, scopes: c.input.scope });
    assert.equal(calls.length, 1, 'no sign-in is needed');
    assert.equal(calls[0].url, TOKEN_URL);
    assert.deepEqual(calls[0].form, { ...c.form, client_id: 'agt_report_bot', client_secret: 'AGENT_SECRET' });
    assert.deepEqual({ token: result.token, expires_in: result.expiresIn, issued_token_type: result.issuedTokenType }, c.result);
    assert.ok(!inspect(result).includes(c.answer.access_token));

    const wrong = agentRecording({}, (url, call) => (call.form?.subject_token ? jsonResponse(txn.cases.wrong_issued_type.answer) : undefined));
    await assert.rejects(wrong.agent.requestTransactionToken('USER_ACCESS_TOKEN'), LumoAuthValidationError);
    await assert.rejects(wrong.agent.requestTransactionToken(''), LumoAuthValidationError);
});

test('LumoAgent.requestTransactionToken of a private key agent signs a client assertion', async () => {
    const { agent, calls } = agentRecording({ clientId: 'agt_report_bot', privateKey: ClientAssertionSigner.generate() }, (url, call) =>
        call.form?.subject_token ? jsonResponse({ access_token: 'TXN.TOKEN.VALUE', issued_token_type: TRANSACTION_TOKEN.TOKEN_TYPE, token_type: 'N_A', expires_in: 300 }) : undefined,
    );
    await agent.requestTransactionToken('USER_ACCESS_TOKEN');
    assert.equal(calls[0].form.client_id, 'agt_report_bot');
    assert.equal(calls[0].form.client_assertion_type, 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
    assert.equal(calls[0].form.client_secret, undefined);
});

test('an agent without a credential gets a configuration error from each helper, and no request', async () => {
    const calls = [];
    const agent = new LumoAgent({ baseUrl: BASE, orgId: ORG, home: '/nonexistent/lumoauth-home', fetch: async (url) => { calls.push(url); return jsonResponse({}); } });
    await assert.rejects(agent.requestTransactionToken('T'), LumoAuthConfigError);
    await assert.rejects(agent.pollUserAuthorization('req-1'), LumoAuthConfigError);
    await assert.rejects(agent.startUserAuthorization({ loginHint: 'a@b.c', authorizationDetails: DETAILS }), LumoAuthConfigError);
    await assert.rejects(agent.reportToolCalls([{ tool: 't', decision: 'allowed' }]), LumoAuthConfigError);
    assert.equal(calls.length, 0);
});

// ── verifyTransactionToken ────────────────────────────────────────────

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

function signJwt(head, claims, key = privateKey) {
    const input = `${b64(head)}.${b64(claims)}`;
    if (head.alg === 'none') return `${input}.`;
    if (head.alg === 'HS256') return `${input}.${createHmac('sha256', 'shared-secret').update(input).digest('base64url')}`;
    const signer = createSign('SHA256');
    signer.update(input);
    return `${input}.${signer.sign({ key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

function timed(value, now) {
    if (typeof value !== 'string') return value;
    const m = /^<now(?: ([+-]) (\d+))?>$/.exec(value);
    if (!m) return value;
    return now + (m[1] ? (m[1] === '+' ? 1 : -1) * Number(m[2]) : 0);
}

function txnParts() {
    const v = txn.verify_cases;
    const now = Math.floor(Date.now() / 1000);
    const claims = Object.fromEntries(Object.entries(v.good_claims).map(([k, value]) => [k, timed(value, now)]));
    return { head: { ...v.good_header }, claims, now };
}
const jwks = () => ({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'key-1', alg: 'ES256', use: 'sig' }] });

test('verifyTransactionToken returns the claims of a good token', { skip }, async () => {
    const { head, claims } = txnParts();
    const verified = await verifyTransactionToken(signJwt(head, claims), { issuer: txn.verify_cases.issuer, jwks: jwks() });
    assert.equal(verified.txn, claims.txn);
    assert.equal(verified.sub, claims.sub);
    assert.equal(verified.purp, claims.purp);
    assert.deepEqual(verified.azd, claims.azd);
    assert.deepEqual(verified.req_ctx, claims.req_ctx);
    assert.equal(verified.iat, claims.iat);
    assert.equal(verified.exp, claims.exp);
    assert.equal(verified.aud, txn.verify_cases.audience);
});

test('verifyTransactionToken reads the keys from the issuer when none are given', { skip }, async () => {
    const { head, claims } = txnParts();
    const requested = [];
    const fetch = async (url) => {
        requested.push(String(url));
        return String(url).endsWith('/openid-configuration')
            ? jsonResponse({ jwks_uri: `${txn.verify_cases.issuer}/.well-known/jwks.json` })
            : jsonResponse(jwks());
    };
    const verified = await verifyTransactionToken(signJwt(head, claims), { issuer: txn.verify_cases.issuer, fetch });
    assert.equal(verified.txn, claims.txn);
    assert.ok(requested.every((url) => url.startsWith(txn.verify_cases.issuer)));
});

for (const c of txn?.verify_cases.refused ?? []) {
    test(`verifyTransactionToken refuses: ${c.why}`, { skip }, async () => {
        const { head, claims, now } = txnParts();
        let key = privateKey;
        for (const [path, value] of Object.entries(c.change)) {
            if (path === 'signature') key = other.privateKey;
            else if (path.startsWith('header.')) head[path.slice(7)] = value;
            else claims[path.slice(7)] = timed(value, now);
        }
        const error = await verifyTransactionToken(signJwt(head, claims, key), { issuer: txn.verify_cases.issuer, jwks: jwks() }).then(() => null, (e) => e);
        assert.ok(error instanceof AccessTokenError, String(error));
        assert.equal(error.code, 'invalid_token');
    });
}

test('verifyTransactionToken: more refusals, and no option skips a check', { skip }, async () => {
    const options = { issuer: txn.verify_cases.issuer, jwks: jwks() };
    const refused = async (change) => {
        const { head, claims, now } = txnParts();
        change(head, claims, now);
        await assert.rejects(verifyTransactionToken(signJwt(head, claims), options), AccessTokenError);
    };
    await refused((h, c, now) => { c.iat = now + 600; });
    await refused((h, c, now) => { c.nbf = now + 600; });
    await refused((h, c) => { delete c.exp; });
    await refused((h, c) => { delete c.iat; });
    await refused((h, c) => { delete c.txn; });
    await refused((h, c) => { c.aud = [txn.verify_cases.audience]; });
    await refused((h) => { delete h.kid; });
    await refused((h) => { h.kid = 'unknown-key'; });
    for (const bad of ['', 'a.b', 'a.b.c.d', 'not a token']) await assert.rejects(verifyTransactionToken(bad, options), AccessTokenError);
    // 60 seconds of leeway, and no more.
    const { head, claims, now } = txnParts();
    claims.exp = now - 30;
    assert.equal((await verifyTransactionToken(signJwt(head, claims), options)).txn, claims.txn);
    // An option that another verifier has changes nothing here.
    const expired = txnParts();
    expired.claims.exp = expired.now - 120;
    await assert.rejects(verifyTransactionToken(signJwt(expired.head, expired.claims), { ...options, clockSkew: 9999, audience: 'x', typ: 'at+jwt' }), AccessTokenError);
    await assert.rejects(verifyTransactionToken(signJwt(head, claims), { jwks: jwks() }), LumoAuthConfigError);
});

test('a transaction token is not an access token: the access token verifier refuses it', { skip }, async () => {
    const { head, claims } = txnParts();
    await assert.rejects(
        verifyAccessToken(signJwt(head, claims), { issuer: txn.verify_cases.issuer, resource: txn.verify_cases.audience, jwks: jwks() }),
        AccessTokenError,
    );
});

test('verifyTransactionToken on a custom domain: the issuer is the bare domain', { skip }, async () => {
    const { head, claims } = txnParts();
    claims.iss = 'https://auth.acme.com';
    claims.aud = 'https://auth.acme.com/txn';
    const verified = await verifyTransactionToken(signJwt(head, claims), { customDomain: 'auth.acme.com', jwks: jwks() });
    assert.equal(verified.iss, 'https://auth.acme.com');
    await assert.rejects(verifyTransactionToken(signJwt(head, { ...claims, aud: txn.verify_cases.audience }), { customDomain: 'auth.acme.com', jwks: jwks() }), AccessTokenError);
});

// ── Debug forms ───────────────────────────────────────────────────────

test('console.log(agent) and JSON.stringify(agent) hold no secret and no token', async () => {
    const { agent } = agentRecording();
    await agent.authenticate();
    for (const text of [inspect(agent, { depth: 8 }), JSON.stringify(agent), `${inspect({ nested: [agent] }, { depth: 8 })}`]) {
        assert.ok(!text.includes('AGENT_SECRET'), text);
        assert.ok(!text.includes('AGENT_ACCESS_TOKEN'), text);
        assert.match(text, /agt_report_bot/);
    }
    assert.equal(agent.toJSON().authentication, 'client_secret');
});
