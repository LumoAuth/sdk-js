// Enrollment by code: LumoAgent.enroll(), agents.startEnrollment(),
// agents.pollEnrollment(), the files on disk and new LumoAgent() loading them.
// The cases come from sdk-contract/vectors/agent-enrollment.json.
//
// Skips the vector cases when the contract is not checked out next to sdk-js
// (LUMO_SDK_CONTRACT overrides the location).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';

import {
    LumoAgent,
    LumoAuthApiError,
    LumoAuthApprovalDeniedError,
    LumoAuthApprovalTimeoutError,
    LumoAuthConfigError,
    LumoAuthRateLimitError,
    LumoAuthValidationError,
    enrollmentPaths,
    findStoredEnrollments,
    jwkThumbprint,
    keyFingerprint,
    readStoredEnrollment,
    traceIdOf,
} from '../dist/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = [process.env.LUMO_SDK_CONTRACT, resolve(HERE, '../../../../sdk-contract')]
    .filter(Boolean)
    .find((d) => existsSync(resolve(d, 'vectors/agent-enrollment.json')));
const skip = !CONTRACT && 'sdk-contract not found';
const vector = CONTRACT ? JSON.parse(readFileSync(resolve(CONTRACT, 'vectors/agent-enrollment.json'), 'utf8')) : null;

const BASE = 'https://app.lumoauth.dev';
const ORG = 'acme';
const START = `${BASE}/orgs/${ORG}/api/v1/agents/enrollments`;
const POLL = `${BASE}/orgs/${ORG}/api/v1/agents/enrollments/token`;
const CODE = 'ENROLLMENT_CODE_SECRET';
const posix = process.platform !== 'win32';

// The environment of the developer's machine must not reach these tests.
for (const name of Object.keys(process.env)) {
    if (/^(LUMOAUTH_|LUMO_|AGENT_)/.test(name)) delete process.env[name];
}

function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function tempHome(t) {
    const home = mkdtempSync(join(tmpdir(), 'lumo-enroll-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    return home;
}

const APPROVED = {
    agent_id: 'agt_0123456789abcdef',
    client_id: 'agt_0123456789abcdef',
    issuer: `${BASE}/orgs/${ORG}/api/v1`,
    token_endpoint: `${BASE}/orgs/${ORG}/api/v1/oauth/token`,
    capabilities: ['invoices:read'],
    can_act_on_behalf_of_users: false,
    owner_user_id: '0195f3c2-0000-7000-8000-000000000001',
    agent_url: `${BASE}/orgs/${ORG}/portal/agents/42`,
};

/**
 * LumoAuth for one enrollment. `polls` are the answers to the poll requests,
 * in order: `{ status, body }`, `{ transport_error: true }` or `'approved'`.
 */
function server({ polls = ['approved'], start, fingerprint, base = BASE, org = ORG } = {}) {
    const START = `${base}/orgs/${org}/api/v1/agents/enrollments`;
    const POLL = `${START}/token`;
    const approved = { ...APPROVED, issuer: `${base}/orgs/${org}/api/v1`, token_endpoint: `${base}/orgs/${org}/api/v1/oauth/token` };
    const calls = [];
    const state = { key: null, pollIndex: 0 };
    const fetch = async (url, init = {}) => {
        const u = String(url);
        const headers = init.headers instanceof Headers ? Object.fromEntries(init.headers) : { ...(init.headers ?? {}) };
        const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : undefined;
        calls.push({ url: u, method: init.method, headers, body });
        if (u === START) {
            state.key = body.jwks.keys[0];
            return jsonResponse(
                start ?? {
                    enrollment_code: CODE,
                    user_code: 'BCDF-GHJK',
                    verification_uri: `${BASE}/orgs/${ORG}/portal/agents/enroll`,
                    verification_uri_complete: `${BASE}/orgs/${ORG}/portal/agents/enroll?code=BCDF-GHJK`,
                    key_fingerprint: fingerprint ?? keyFingerprint(state.key.kid),
                    pre_ticked: 1,
                    expires_in: 900,
                    interval: 5,
                },
                201,
            );
        }
        if (u === POLL) {
            const step = polls[Math.min(state.pollIndex++, polls.length - 1)];
            if (step === 'approved') return jsonResponse({ ...approved, key_id: state.key.kid });
            if (step.transport_error) throw new TypeError('fetch failed');
            return jsonResponse(step.body, step.status);
        }
        if (u.endsWith('/oauth/token')) return jsonResponse({ access_token: 'at-enrolled', token_type: 'DPoP', expires_in: 3600 });
        return jsonResponse({ allowed: true, action: 'invoices:read' });
    };
    return { fetch, calls, state };
}

/** A clock that does not wait: `sleeps` lists the seconds of every wait. */
function clock() {
    let t = Date.parse('2026-12-24T10:00:00Z');
    const sleeps = [];
    return {
        sleeps,
        now: () => t,
        sleep: async (ms) => {
            sleeps.push(ms / 1000);
            t += ms;
        },
    };
}

function enrollOptions(home, srv, extra = {}) {
    return {
        baseUrl: BASE,
        orgId: ORG,
        home,
        capabilities: ['invoices:read'],
        fetch: srv.fetch,
        onCode: () => undefined,
        clock: clock(),
        ...extra,
    };
}

// ── The start request ─────────────────────────────────────────────────

test('the key of the vector has the thumbprint and the fingerprint of the vector', { skip }, () => {
    const s = vector.start_request;
    assert.equal(jwkThumbprint(s.public_jwk), s.thumbprint);
    assert.equal(keyFingerprint(s.thumbprint), s.fingerprint);
});

test('agents.startEnrollment sends the body of the vector, with no credential', { skip }, async () => {
    const s = vector.start_request;
    const srv = server({ start: s.answer });
    // A client that holds a credential: the start request must not carry it.
    const agent = new LumoAgent({ baseUrl: BASE, orgId: ORG, clientId: 'agt_other', clientSecret: 'AGENT_SECRET', fetch: srv.fetch });
    const result = await agent.agents.startEnrollment({
        name: s.input.name,
        hostLabel: s.input.host_label,
        publicJwk: { ...s.public_jwk, kid: s.thumbprint },
        capabilities: s.input.capabilities,
        delegation: s.input.delegation,
    });
    assert.equal(srv.calls.length, 1, 'no token request is made');
    assert.equal(srv.calls[0].url, START);
    assert.deepEqual(srv.calls[0].body, s.body);
    const sent = Object.keys(srv.calls[0].headers).map((h) => h.toLowerCase());
    for (const name of ['authorization', 'x-api-key', 'dpop']) assert.ok(!sent.includes(name), name);
    assert.ok(!JSON.stringify(srv.calls[0].body).includes('agt_other'));

    for (const [member, camel] of [
        ['user_code', 'userCode'],
        ['verification_uri', 'verificationUri'],
        ['verification_uri_complete', 'verificationUriComplete'],
        ['key_fingerprint', 'keyFingerprint'],
        ['expires_in', 'expiresIn'],
    ]) {
        assert.equal(result[camel], s.shown[member]);
    }
    assert.equal(result.interval, s.answer.interval);
    assert.equal(result.preTicked, s.answer.pre_ticked);
    // The code is there for the poll, and in no text form of the result.
    assert.equal(result.enrollmentCode, s.answer.enrollment_code);
    assert.ok(!JSON.stringify(result).includes(s.answer.enrollment_code));
    assert.ok(!inspect(result, { depth: 5 }).includes(s.answer.enrollment_code));
    assert.ok(!Object.keys(result).includes('enrollmentCode'));
});

test('startEnrollment refuses a bad capability list and a private key before any request', async () => {
    const srv = server();
    const agent = new LumoAgent({ baseUrl: BASE, orgId: ORG, clientId: 'a', clientSecret: 's', fetch: srv.fetch });
    const publicJwk = { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', kid: 'kid' };
    const bad = [
        [],
        Array.from({ length: 201 }, (_, i) => `r${i}:read`),
        ['invoices:read', 'invoices:read'],
        ['invoices.read'],
        [''],
        [{ risk: 'read' }],
        undefined,
    ];
    for (const capabilities of bad) {
        await assert.rejects(agent.agents.startEnrollment({ name: 'bot', publicJwk, capabilities }), LumoAuthValidationError);
    }
    await assert.rejects(
        agent.agents.startEnrollment({ name: 'bot', publicJwk: { ...publicJwk, d: 'PRIVATE_MEMBER' }, capabilities: ['a:b'] }),
        (err) => err instanceof LumoAuthValidationError && !err.message.includes('PRIVATE_MEMBER'),
    );
    await assert.rejects(LumoAgent.enroll({ baseUrl: BASE, orgId: ORG, capabilities: ['invoices.read'], fetch: srv.fetch, home: '/nonexistent' }), LumoAuthValidationError);
    assert.equal(srv.calls.length, 0);
});

// ── The poll request ──────────────────────────────────────────────────

for (const c of vector?.poll_cases ?? []) {
    const label = c.transport_error ? 'transport error' : `${c.status} ${JSON.stringify(c.body).slice(0, 60)}`;
    test(`agents.pollEnrollment: ${label}: ${c.action}`, { skip }, async () => {
        const srv = server({ polls: [c] });
        const agent = new LumoAgent({ baseUrl: BASE, orgId: ORG, clientId: 'agt_other', clientSecret: 'AGENT_SECRET', fetch: srv.fetch });
        const outcome = await agent.agents.pollEnrollment(CODE).then(
            (value) => ({ value }),
            (error) => ({ error }),
        );
        assert.equal(srv.calls.length, 1);
        assert.equal(srv.calls[0].url, POLL);
        assert.deepEqual(srv.calls[0].body, { enrollment_code: CODE });
        assert.ok(!Object.keys(srv.calls[0].headers).some((h) => h.toLowerCase() === 'authorization'));
        // No error text holds the code.
        if (outcome.error) assert.ok(!`${outcome.error.message} ${inspect(outcome.error)}`.includes(CODE));

        if (c.transport_error) return assert.equal(outcome.error?.name, 'LumoAuthNetworkError');
        if (c.status === 200 && c.body.agent_id) {
            assert.equal(outcome.value.status, 'approved');
            assert.equal(outcome.value.agent.agentId, c.body.agent_id);
            assert.equal(outcome.value.agent.issuer, c.body.issuer);
            assert.equal(outcome.value.agent.tokenEndpoint, c.body.token_endpoint);
            assert.deepEqual(outcome.value.agent.capabilities, c.body.capabilities);
            return undefined;
        }
        if (c.status === 200) return assert.ok(outcome.error instanceof LumoAuthValidationError);
        switch (c.body.error) {
            case 'authorization_pending':
                return assert.deepEqual(outcome.value, { status: 'pending', slowDown: false });
            case 'slow_down':
                return assert.deepEqual(outcome.value, { status: 'pending', slowDown: true });
            case 'access_denied':
                return assert.ok(outcome.error instanceof LumoAuthApprovalDeniedError);
            case 'expired_token':
                return assert.ok(outcome.error instanceof LumoAuthApprovalTimeoutError);
            case 'too_many_requests':
                return assert.ok(outcome.error instanceof LumoAuthRateLimitError);
            default:
                assert.ok(outcome.error instanceof LumoAuthApiError, String(outcome.error));
                return assert.equal(outcome.error.statusCode, 400);
        }
    });
}

// ── enroll ────────────────────────────────────────────────────────────

test('enroll: creates a key, shows the code, polls, stores the two files and returns a ready agent', async (t) => {
    const home = tempHome(t);
    const srv = server({
        polls: [
            { status: 400, body: { error: 'authorization_pending' } },
            { status: 400, body: { error: 'slow_down' } },
            { transport_error: true },
            'approved',
        ],
    });
    const shown = [];
    const c = clock();
    const agent = await LumoAgent.enroll(enrollOptions(home, srv, { onCode: (info) => shown.push(info), clock: c, name: 'invoice-bot on build-7', hostLabel: 'build-7' }));

    // The requests: one start, four polls, no credential, one trace id.
    const start = srv.calls[0];
    assert.equal(start.url, START);
    const key = start.body.jwks.keys[0];
    assert.deepEqual(Object.keys(key).sort(), ['alg', 'crv', 'kid', 'kty', 'use', 'x', 'y']);
    assert.equal(key.kid, jwkThumbprint(key));
    assert.equal(start.body.host, 'other');
    assert.equal(start.body.delegation, false);
    assert.deepEqual(start.body.capabilities, [{ scope: 'invoices:read', risk: 'read', label: 'invoices:read', checked: true }]);
    const polls = srv.calls.slice(1);
    assert.equal(polls.length, 4);
    for (const call of srv.calls) {
        assert.ok(!Object.keys(call.headers).some((h) => ['authorization', 'x-api-key', 'dpop'].includes(h.toLowerCase())), call.url);
    }
    const traces = new Set(srv.calls.map((call) => traceIdOf(call.headers.traceparent)));
    assert.equal(traces.size, 1);
    assert.notEqual([...traces][0], null);
    // No faster than the interval; slow_down adds 5 seconds; a transport error is polled again.
    assert.deepEqual(c.sleeps, [5, 5, 10, 10]);

    // What the person sees: public values only.
    assert.equal(shown.length, 1);
    assert.deepEqual(Object.keys(shown[0]).sort(), ['expiresIn', 'keyFingerprint', 'userCode', 'verificationUri', 'verificationUriComplete']);
    assert.equal(shown[0].keyFingerprint, keyFingerprint(key.kid));
    assert.ok(!JSON.stringify(shown).includes(CODE));

    // The files.
    const paths = enrollmentPaths({ baseUrl: BASE, orgId: ORG }, { home });
    assert.equal(paths.json, join(home, 'agents', 'app.lumoauth.dev', ORG, 'default.json'));
    const record = JSON.parse(readFileSync(paths.json, 'utf8'));
    const expected = vector?.stored_enrollment;
    if (expected) {
        assert.deepEqual(Object.keys(record).sort(), Object.keys(expected).sort());
        assert.deepEqual({ ...record, key_id: expected.key_id, enrolled_at: expected.enrolled_at }, expected);
    }
    assert.match(record.enrolled_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.equal(record.key_id, key.kid);
    const pem = readFileSync(paths.key, 'utf8');
    assert.match(pem, /^-----BEGIN PRIVATE KEY-----/);
    assert.ok(!readFileSync(paths.json, 'utf8').includes(CODE));
    assert.ok(!readFileSync(paths.json, 'utf8').includes('PRIVATE KEY'));
    assert.deepEqual(readdirSync(paths.directory).sort(), ['default.json', 'default.key.pem'], 'no temporary file is left');
    if (posix) {
        assert.equal(statSync(paths.key).mode & 0o777, 0o600);
        assert.equal(statSync(paths.json).mode & 0o777, 0o600);
        for (const dir of [paths.directory, dirname(paths.directory), join(home, 'agents')]) {
            assert.equal(statSync(dir).mode & 0o777, 0o700, dir);
        }
    }

    // The agent: the stored key signs the assertion, and a DPoP proof goes with every request.
    assert.equal(agent.clientId, APPROVED.agent_id);
    assert.equal(agent.enrollment.agent_id, APPROVED.agent_id);
    assert.equal(await agent.isAllowed('invoices:read'), true);
    const token = srv.calls.find((call) => call.url.endsWith('/oauth/token'));
    assert.equal(token.body.client_id, APPROVED.agent_id);
    assert.equal(token.body.client_secret, undefined);
    const [h, p, sig] = token.body.client_assertion.split('.');
    const header = JSON.parse(Buffer.from(h, 'base64url').toString());
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
    assert.equal(header.kid, key.kid);
    assert.equal(claims.aud, APPROVED.issuer);
    assert.equal(claims.iss, APPROVED.agent_id);
    const publicKey = createPublicKey({ key: { kty: key.kty, crv: key.crv, x: key.x, y: key.y }, format: 'jwk' });
    assert.ok(cryptoVerify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
    assert.ok(token.headers.DPoP, 'the token request carries a DPoP proof');
    const ask = srv.calls.find((call) => call.url.endsWith('/agents/ask'));
    assert.match(ask.headers.Authorization, /^DPoP /);
    assert.ok(ask.headers.DPoP);

    // No text form of the agent holds the key.
    const body = pem.split('\n').slice(1, 3).join('');
    assert.ok(!inspect(agent, { depth: 6 }).includes(body.slice(0, 40)));
});

test('enroll without onCode writes three lines to standard error, and never the enrollment code', async (t) => {
    const home = tempHome(t);
    const srv = server();
    const written = [];
    const original = process.stderr.write;
    process.stderr.write = (chunk) => {
        written.push(String(chunk));
        return true;
    };
    try {
        await LumoAgent.enroll(enrollOptions(home, srv, { onCode: undefined }));
    } finally {
        process.stderr.write = original;
    }
    const text = written.join('');
    const lines = text.trim().split('\n');
    assert.equal(lines.length, 3);
    assert.match(lines[0], /https:\/\/app\.lumoauth\.dev\/orgs\/acme\/portal\/agents\/enroll\?code=BCDF-GHJK/);
    assert.match(lines[1], /BCDF-GHJK/);
    assert.match(lines[2], new RegExp(keyFingerprint(srv.state.key.kid)));
    assert.match(lines[2], /Approve only when the page shows the same fingerprint/);
    assert.ok(!text.includes(CODE));
});

test('enroll: the name and the host label default to the program and the machine', async (t) => {
    const srv = server();
    await LumoAgent.enroll(enrollOptions(tempHome(t), srv));
    const body = srv.calls[0].body;
    assert.match(body.name, / on /);
    assert.ok(body.name.length <= 100 && body.host_label.length > 0 && body.host_label.length <= 100);
    const named = server();
    await LumoAgent.enroll(enrollOptions(tempHome(t), named, { host: 'hermes', delegation: true, name: 'x'.repeat(300) }));
    assert.equal(named.calls[0].body.host, 'hermes');
    assert.equal(named.calls[0].body.delegation, true);
    assert.equal(named.calls[0].body.name.length, 100);
});

test('enroll: a fingerprint of another key stops the enrollment before any poll', { skip }, async (t) => {
    const home = tempHome(t);
    const srv = server({ fingerprint: vector.fingerprint_mismatch.answer_key_fingerprint });
    let shown = 0;
    await assert.rejects(LumoAgent.enroll(enrollOptions(home, srv, { onCode: () => shown++ })), LumoAuthValidationError);
    assert.equal(srv.calls.length, 1, 'no poll');
    assert.equal(shown, 0, 'the code is not shown');
    assert.equal(existsSync(join(home, 'agents')), false, 'nothing is stored');
});

const ENDINGS = [
    ['access_denied', { status: 400, body: { error: 'access_denied' } }, LumoAuthApprovalDeniedError],
    ['expired_token', { status: 400, body: { error: 'expired_token' } }, LumoAuthApprovalTimeoutError],
    ['invalid_request', { status: 400, body: { error: 'invalid_request', error_description: 'enrollment_code is required.' } }, LumoAuthApiError],
    ['too_many_requests', { status: 429, body: { error: 'too_many_requests' } }, LumoAuthRateLimitError],
    ['an answer without an agent', { status: 200, body: { agent_id: '', issuer: `${BASE}/orgs/${ORG}/api/v1` } }, LumoAuthValidationError],
];
for (const [name, step, errorClass] of ENDINGS) {
    test(`enroll: ${name} ends the wait with ${errorClass.name}, and nothing is stored`, async (t) => {
        const home = tempHome(t);
        const srv = server({ polls: [{ status: 400, body: { error: 'authorization_pending' } }, step] });
        const error = await LumoAgent.enroll(enrollOptions(home, srv)).catch((e) => e);
        assert.ok(error instanceof errorClass, String(error));
        assert.equal(srv.calls.length, 3);
        assert.equal(existsSync(join(home, 'agents')), false);
        assert.ok(!`${error.message} ${error.stack} ${inspect(error)}`.includes(CODE));
    });
}

test('enroll: the wait ends with a timeout when expires_in seconds have passed', async (t) => {
    const home = tempHome(t);
    const srv = server({ polls: [{ status: 400, body: { error: 'authorization_pending' } }] });
    const c = clock();
    await assert.rejects(LumoAgent.enroll(enrollOptions(home, srv, { clock: c })), LumoAuthApprovalTimeoutError);
    assert.equal(c.sleeps.reduce((a, b) => a + b, 0), 900);
    assert.equal(existsSync(join(home, 'agents')), false);
});

test('enroll: transport errors are polled again until the time is over', async (t) => {
    const srv = server({ polls: [{ transport_error: true }] });
    await assert.rejects(LumoAgent.enroll(enrollOptions(tempHome(t), srv)), LumoAuthApprovalTimeoutError);
    assert.equal(srv.calls.length, 1 + 180);
});

test('enroll: an aborted wait rejects with the reason of the signal', async (t) => {
    const srv = server({ polls: [{ status: 400, body: { error: 'authorization_pending' } }] });
    const controller = new AbortController();
    const c = clock();
    const sleep = async (ms) => {
        await c.sleep(ms);
        if (c.sleeps.length === 3) controller.abort(new Error('stopped'));
    };
    await assert.rejects(LumoAgent.enroll(enrollOptions(tempHome(t), srv, { signal: controller.signal, clock: { now: c.now, sleep } })), /stopped/);
});

test('enroll never overwrites a stored enrollment: the second call loads it and makes no request', async (t) => {
    const home = tempHome(t);
    const first = server();
    const a = await LumoAgent.enroll(enrollOptions(home, first));
    const second = server();
    const b = await LumoAgent.enroll(enrollOptions(home, second));
    assert.equal(second.calls.length, 0);
    assert.equal(b.clientId, a.clientId);
    assert.equal(b.enrollment.key_id, a.enrollment.key_id);

    // replace: true enrolls again, with a new key.
    const third = server();
    const c = await LumoAgent.enroll(enrollOptions(home, third, { replace: true }));
    assert.equal(third.calls[0].url, START);
    assert.notEqual(c.enrollment.key_id, a.enrollment.key_id);
    assert.equal(readStoredEnrollment(enrollmentPaths({ baseUrl: BASE, orgId: ORG }, { home })).record.key_id, c.enrollment.key_id);
});

test('enroll needs an organization, and a profile of its own gets files of its own', async (t) => {
    const home = tempHome(t);
    await assert.rejects(LumoAgent.enroll({ baseUrl: BASE, home, capabilities: ['a:b'], fetch: server().fetch }), /LUMOAUTH_ORG_ID/);
    await LumoAgent.enroll(enrollOptions(home, server(), { profile: 'billing' }));
    assert.ok(existsSync(join(home, 'agents', 'app.lumoauth.dev', ORG, 'billing.json')));
    assert.ok(existsSync(join(home, 'agents', 'app.lumoauth.dev', ORG, 'billing.key.pem')));
});

// ── The store ─────────────────────────────────────────────────────────

for (const c of vector?.store_paths ?? []) {
    test(`store path: ${c.base_url ?? c.custom_domain} ${c.org_id ?? '_'} ${c.profile}`, { skip }, () => {
        const paths = enrollmentPaths({ baseUrl: c.base_url ?? BASE, orgId: c.org_id, customDomain: c.custom_domain }, { profile: c.profile, home: c.home });
        assert.equal(paths.json, c.json);
        assert.equal(paths.key, c.key);
    });
}

test('the store directory comes from LUMOAUTH_HOME and the profile from LUMOAUTH_AGENT_PROFILE', () => {
    process.env.LUMOAUTH_HOME = '/srv/agent/state';
    process.env.LUMOAUTH_AGENT_PROFILE = 'billing';
    try {
        const paths = enrollmentPaths({ baseUrl: BASE, orgId: ORG });
        assert.equal(paths.json, '/srv/agent/state/agents/app.lumoauth.dev/acme/billing.json');
        // An option wins over the environment.
        assert.equal(enrollmentPaths({ baseUrl: BASE, orgId: ORG }, { profile: 'p', home: '/x' }).json, '/x/agents/app.lumoauth.dev/acme/p.json');
    } finally {
        delete process.env.LUMOAUTH_HOME;
        delete process.env.LUMOAUTH_AGENT_PROFILE;
    }
});

for (const profile of vector?.invalid_profiles ?? []) {
    test(`profile ${JSON.stringify(profile)} is a configuration error`, { skip }, async () => {
        assert.throws(() => enrollmentPaths({ baseUrl: BASE, orgId: ORG }, { profile, home: '/tmp/x' }), LumoAuthConfigError);
        assert.throws(() => new LumoAgent({ baseUrl: BASE, orgId: ORG, profile, home: '/tmp/x' }), LumoAuthConfigError);
        await assert.rejects(LumoAgent.enroll({ baseUrl: BASE, orgId: ORG, profile, home: '/tmp/x', capabilities: ['a:b'] }), LumoAuthConfigError);
    });
}

// ── Loading ───────────────────────────────────────────────────────────

async function enrolled(t, extra = {}) {
    const home = tempHome(t);
    await LumoAgent.enroll(enrollOptions(home, server({ base: extra.baseUrl, org: extra.orgId }), extra));
    return { home, paths: enrollmentPaths({ baseUrl: extra.baseUrl ?? BASE, orgId: extra.orgId ?? ORG }, { home, profile: extra.profile }) };
}

test('new LumoAgent() with no credential loads the stored enrollment and makes no request', async (t) => {
    const { home } = await enrolled(t);
    const srv = server();
    const agent = new LumoAgent({ baseUrl: BASE, orgId: ORG, home, fetch: srv.fetch });
    assert.equal(srv.calls.length, 0);
    assert.equal(agent.clientId, APPROVED.agent_id);
    assert.equal(agent.orgId, ORG);
    assert.ok(agent.dpopSigner, 'a DPoP key is made in memory');
    await agent.authenticate();
    const token = srv.calls[0];
    assert.ok(token.body.client_assertion);
    assert.ok(token.headers.DPoP);
    const claims = JSON.parse(Buffer.from(token.body.client_assertion.split('.')[1], 'base64url').toString());
    assert.equal(claims.aud, APPROVED.issuer);
});

test('without an organization, the one stored enrollment of the profile is used, with its address', async (t) => {
    const { home } = await enrolled(t, { baseUrl: 'https://eu.app.lumoauth.dev', orgId: 'northwind' });
    const agent = new LumoAgent({ home });
    assert.equal(agent.baseUrl, 'https://eu.app.lumoauth.dev');
    assert.equal(agent.orgId, 'northwind');
    assert.equal(agent.clientId, APPROVED.agent_id);
    assert.equal(findStoredEnrollments({ home }).length, 1);
});

test('without an organization, two stored enrollments are a configuration error that lists them', async (t) => {
    const { home } = await enrolled(t);
    await LumoAgent.enroll(enrollOptions(home, server({ org: 'other-org' }), { orgId: 'other-org' }));
    assert.throws(
        () => new LumoAgent({ home }),
        (err) => {
            assert.ok(err instanceof LumoAuthConfigError);
            assert.match(err.message, /LUMOAUTH_ORG_ID/);
            assert.ok(err.message.includes(join('acme', 'default.json')));
            assert.ok(err.message.includes(join('other-org', 'default.json')));
            return true;
        },
    );
    // With the organization, the choice is made.
    assert.equal(new LumoAgent({ home, orgId: 'other-org' }).orgId, 'other-org');
});

test('a configured client ID that is not the stored agent is a configuration error', async (t) => {
    const { home } = await enrolled(t);
    assert.throws(() => new LumoAgent({ baseUrl: BASE, orgId: ORG, home, clientId: 'agt_someone_else' }), LumoAuthConfigError);
    assert.equal(new LumoAgent({ baseUrl: BASE, orgId: ORG, home, clientId: APPROVED.agent_id }).clientId, APPROVED.agent_id);
});

test('a credential by argument or from the environment wins: the stored enrollment is not loaded', async (t) => {
    const { home } = await enrolled(t);
    assert.equal(new LumoAgent({ baseUrl: BASE, orgId: ORG, home, clientId: 'agt_x', clientSecret: 's' }).enrollment, null);
    process.env.LUMOAUTH_AGENT_CLIENT_ID = 'agt_env';
    process.env.LUMOAUTH_AGENT_CLIENT_SECRET = 'secret-env';
    try {
        const agent = new LumoAgent({ baseUrl: BASE, orgId: ORG, home });
        assert.equal(agent.enrollment, null);
        assert.equal(agent.clientId, 'agt_env');
        // enroll() returns the enrolled agent, whatever the environment holds.
        const again = await LumoAgent.enroll(enrollOptions(home, server()));
        assert.equal(again.clientId, APPROVED.agent_id);
    } finally {
        delete process.env.LUMOAUTH_AGENT_CLIENT_ID;
        delete process.env.LUMOAUTH_AGENT_CLIENT_SECRET;
    }
});

test('a key file that the group or others can read is refused, and the message says chmod 600', { skip: !posix && 'POSIX only' }, async (t) => {
    const { home, paths } = await enrolled(t);
    for (const mode of [0o640, 0o604, 0o660, 0o644]) {
        chmodSync(paths.key, mode);
        assert.throws(
            () => new LumoAgent({ baseUrl: BASE, orgId: ORG, home }),
            (err) => err instanceof LumoAuthConfigError && err.message.includes(paths.key) && /chmod 600/.test(err.message),
        );
    }
    chmodSync(paths.key, 0o600);
    assert.equal(new LumoAgent({ baseUrl: BASE, orgId: ORG, home }).clientId, APPROVED.agent_id);
});

test('a stored enrollment that cannot be used is a configuration error, never another credential', async (t) => {
    const { home, paths } = await enrolled(t);
    const good = readFileSync(paths.json, 'utf8');
    const pem = readFileSync(paths.key, 'utf8');
    const secret = pem.split('\n')[1];
    const load = () => new LumoAgent({ baseUrl: BASE, orgId: ORG, home });
    const broken = (write, pattern) => {
        write();
        assert.throws(load, (err) => {
            assert.ok(err instanceof LumoAuthConfigError, String(err));
            assert.match(err.message, pattern);
            assert.ok(!err.message.includes(secret) && !inspect(err).includes(secret), 'the key is not in the error');
            return true;
        });
        writeFileSync(paths.json, good, { mode: 0o600 });
        writeFileSync(paths.key, pem, { mode: 0o600 });
    };
    const record = JSON.parse(good);

    broken(() => writeFileSync(paths.json, '{ not json'), /cannot be read/);
    broken(() => writeFileSync(paths.json, JSON.stringify({ ...record, version: 2 })), /version/);
    broken(() => writeFileSync(paths.json, JSON.stringify({ ...record, agent_id: '' })), /agent_id/);
    broken(() => writeFileSync(paths.json, JSON.stringify({ ...record, key_file: '../default.key.pem' })), /key_file/);
    broken(() => writeFileSync(paths.json, JSON.stringify({ ...record, key_file: 'missing.key.pem' })), /missing/);
    broken(() => writeFileSync(paths.json, JSON.stringify({ ...record, key_id: 'another-thumbprint' })), /key_id/);
    broken(() => writeFileSync(paths.key, `-----BEGIN PRIVATE KEY-----\n${secret}\n-----END PRIVATE KEY-----\n`, { mode: 0o600 }), /does not hold/);

    // A reader ignores members that it does not know.
    writeFileSync(paths.json, JSON.stringify({ ...record, a_new_member: true }), { mode: 0o600 });
    assert.equal(load().clientId, APPROVED.agent_id);
});

test('a key file in another directory is found through key_file only as a file name', async (t) => {
    const { home, paths } = await enrolled(t);
    const record = JSON.parse(readFileSync(paths.json, 'utf8'));
    mkdirSync(join(home, 'elsewhere'), { mode: 0o700 });
    writeFileSync(join(home, 'elsewhere', 'k.pem'), readFileSync(paths.key), { mode: 0o600 });
    writeFileSync(paths.json, JSON.stringify({ ...record, key_file: join(home, 'elsewhere', 'k.pem') }), { mode: 0o600 });
    assert.throws(() => new LumoAgent({ baseUrl: BASE, orgId: ORG, home }), LumoAuthConfigError);
});
