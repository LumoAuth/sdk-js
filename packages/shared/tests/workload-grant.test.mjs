// Workload Authorization Grant (draft-carleton-workload-authz-grant-02).
//
// Two calls: an agent asks LumoAuth for a grant that names it at another
// authorization server (auth.requestWorkloadGrant), and a grant is presented
// at a token endpoint for an access token (auth.redeemWorkloadGrant).
//
// The vector tests run sdk-contract/vectors/workload-grant.json through the
// SDK. They are skipped when the contract is not checked out next to sdk-js
// (LUMO_SDK_CONTRACT overrides the location). The behaviour tests below them
// need no contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { inspect } from 'node:util';

import * as sdk from '../dist/index.mjs';

const {
    AuthModule,
    WORKLOAD_GRANT,
    TOKEN_TYPES,
    WebCryptoDpopSigner,
    decodeJws,
    LumoAuthApiError,
    LumoAuthBudgetExceededError,
    LumoAuthError,
    LumoAuthNetworkError,
    LumoAuthValidationError,
} = sdk;

const BASE = 'https://app.lumoauth.dev';
const ORG = 'acme-corp';
const TOKEN_URL = `${BASE}/orgs/${ORG}/api/v1/oauth/token`;
const AUDIENCE = 'https://auth.tickets.example';
const RESOURCE = 'https://tickets.example/mcp';
const ELSEWHERE = 'https://auth.tickets.example/oauth/token';
const WAG = 'urn:ietf:params:oauth:token-type:wag';
const GRANT_ANSWER = {
    access_token: 'GRANT.JWT.VALUE',
    issued_token_type: WAG,
    token_type: 'N_A',
    expires_in: 300,
    scope: 'tickets:read tickets:write',
};
const TOKEN_ANSWER = { access_token: 'at-resource', token_type: 'Bearer', expires_in: 900, scope: 'tickets:read' };

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = [process.env.LUMO_SDK_CONTRACT, resolve(HERE, '../../../../sdk-contract')]
    .filter(Boolean)
    .find((d) => existsSync(resolve(d, 'routes.json')));
const load = (f) => JSON.parse(readFileSync(resolve(CONTRACT, f), 'utf8'));
const VECTOR = CONTRACT ? load('vectors/workload-grant.json') : {};
const needsContract = { skip: !CONTRACT && 'sdk-contract not found' };

const json = (status, body, headers = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const NONCE = () => json(400, { error: 'use_dpop_nonce' }, { 'DPoP-Nonce': 'n-1' });
const DPOP_PEM = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });

/** An AuthModule whose fetch answers from a list and records every request. */
function auth(answers = [], config = {}) {
    const calls = [];
    const queue = [...answers];
    const fetch = async (url, init) => {
        calls.push({
            url: String(url),
            init,
            method: init.method,
            headers: init.headers ?? {},
            form: Object.fromEntries(new URLSearchParams(String(init.body))),
        });
        const next = queue.shift();
        if (!next) throw new Error('no answer left');
        return typeof next === 'function' ? next() : next;
    };
    // A client ID is configured, and neither call may send it.
    return { mod: new AuthModule({ baseUrl: BASE, orgId: ORG, clientId: 'app-client', fetch, ...config }), calls };
}

function assertNoCredentials(call) {
    const names = Object.keys(call.headers).map((name) => name.toLowerCase());
    assert.equal(names.includes('authorization'), false, 'no Authorization header');
    assert.equal(names.includes('x-api-key'), false, 'no API key');
    for (const field of ['client_id', 'client_secret', 'client_assertion', 'client_assertion_type']) {
        assert.equal(field in call.form, false, `no ${field}`);
    }
}

/** Every text of an error that a log line could carry. */
const errorText = (e) => `${e.message} ${JSON.stringify(e.issues ?? null)} ${JSON.stringify(e.body ?? null)} ${String(e.stack)}`;

// ── The contract ──────────────────────────────────────────────────────

test('the constants match the contract', needsContract, () => {
    const names = [];
    for (const [key, spec] of Object.entries(VECTOR.constants)) {
        const [object, member, ...rest] = spec.names.js.split('.');
        assert.equal(object, 'WORKLOAD_GRANT', `${key}: ${spec.names.js}`);
        assert.equal(rest.length, 0);
        assert.equal(sdk[object][member], spec.value, `${key}: ${spec.names.js}`);
        names.push(member);
    }
    assert.deepEqual(Object.keys(WORKLOAD_GRANT).sort(), names.sort(), 'WORKLOAD_GRANT and the contract list the same constants');
    // The grant token type is never a subject or actor token type.
    assert.equal(Object.values(TOKEN_TYPES).includes(WORKLOAD_GRANT.TOKEN_TYPE), false);
});

test('the methods of the contract exist on the auth module', needsContract, () => {
    for (const [key, spec] of Object.entries(VECTOR.methods)) {
        const [namespace, method] = spec.auth.js.split('.');
        assert.equal(namespace, 'auth');
        assert.equal(typeof AuthModule.prototype[method], 'function', `${key}: ${spec.auth.js}`);
    }
});

test('the capability is claimed', needsContract, () => {
    assert.ok(load('features.json').sdks.js.capabilities.includes('workload_authorization_grant'));
});

for (const name of ['request', 'request_with_scopes']) {
    test(`request sends the form of the contract (${name})`, needsContract, async () => {
        const spec = VECTOR.cases[name];
        const { mod, calls } = auth([json(200, spec.answer)]);

        const grant = await mod.requestWorkloadGrant(spec.input.subject_token, spec.input.audience, {
            scopes: spec.input.scopes,
        });

        assert.equal(calls.length, 1);
        assert.equal(calls[0].method, 'POST');
        assert.equal(calls[0].url, TOKEN_URL);
        assert.deepEqual(calls[0].form, spec.form);
        assertNoCredentials(calls[0]);
        assert.deepEqual(
            { grant: grant.grant, expires_in: grant.expiresIn, scope: grant.scope, audience: grant.audience },
            spec.result,
        );
    });
}

test('an answer that is not a grant is never returned as one', needsContract, async () => {
    const refused = VECTOR.refused_answers_of_request;
    assert.ok(refused.length > 0);
    for (const entry of refused) {
        const { mod } = auth([json(200, entry.answer)]);
        await assert.rejects(mod.requestWorkloadGrant('AGENT_ACCESS_TOKEN', AUDIENCE), (e) => {
            assert.ok(e instanceof LumoAuthValidationError, entry.why);
            if (entry.answer.access_token) {
                assert.equal(errorText(e).includes(entry.answer.access_token), false, `${entry.why}: the token of the answer is not in the error`);
            }
            return true;
        });
    }
});

test('redeem sends the form of the contract', needsContract, async () => {
    const spec = VECTOR.cases.redeem;
    const { mod, calls } = auth([json(200, spec.answer)]);

    const answer = await mod.redeemWorkloadGrant(spec.input.assertion, spec.input.resource);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, TOKEN_URL);
    assert.deepEqual(calls[0].form, spec.form);
    assertNoCredentials(calls[0]);
    assert.deepEqual(answer, spec.answer);
});

test('redeem at another authorization server', needsContract, async () => {
    const spec = VECTOR.cases.redeem_elsewhere;
    const { mod, calls } = auth([json(200, spec.answer)]);

    const answer = await mod.redeemWorkloadGrant(spec.input.assertion, spec.input.resource, {
        scopes: spec.input.scopes,
        tokenEndpoint: spec.input.token_endpoint,
    });

    assert.equal(calls.length, 1, 'that URL and nowhere else');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, spec.url);
    assert.deepEqual(calls[0].form, spec.form);
    assertNoCredentials(calls[0]);
    assert.equal(calls[0].init.redirect, 'error', 'the grant is never sent on to another address');
    assert.deepEqual(answer, spec.answer);
});

test('the token endpoints of the contract', needsContract, async () => {
    for (const url of VECTOR.token_endpoints.accepted) {
        const { mod, calls } = auth([json(200, TOKEN_ANSWER)]);
        await mod.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE, { tokenEndpoint: url });
        assert.equal(calls[0].url, url);
    }
    for (const url of VECTOR.token_endpoints.refused) {
        const { mod, calls } = auth([json(200, TOKEN_ANSWER)]);
        await assert.rejects(
            mod.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE, { tokenEndpoint: url }),
            LumoAuthValidationError,
            `refused: ${JSON.stringify(url)}`,
        );
        assert.equal(calls.length, 0, `a refused URL is never requested: ${JSON.stringify(url)}`);
    }
});

// ── Request ───────────────────────────────────────────────────────────

test('request returns the grant', async () => {
    const { mod, calls } = auth([json(200, GRANT_ANSWER)]);

    const grant = await mod.requestWorkloadGrant('agent-token', AUDIENCE);

    assert.deepEqual(grant, { grant: 'GRANT.JWT.VALUE', expiresIn: 300, scope: 'tickets:read tickets:write', audience: AUDIENCE });
    assert.deepEqual(calls[0].form, {
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        requested_token_type: WAG,
        audience: AUDIENCE,
        subject_token: 'agent-token',
        subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    });
    assert.equal(calls[0].headers['Content-Type'], 'application/x-www-form-urlencoded');
    // As every token request: the SDK follows only a redirect of the same origin itself.
    assert.equal(calls[0].init.redirect, 'manual', "the organization's token endpoint is called as every token request");
    // A grant is a credential: not in a log line.
    assert.equal(inspect(grant).includes('GRANT.JWT.VALUE'), false);
    assert.equal(inspect({ result: grant }, { depth: 5 }).includes('GRANT.JWT.VALUE'), false);
    assert.match(inspect(grant), /expiresIn: 300/);
    // The value itself stays a plain object.
    assert.deepEqual(Object.keys(grant), ['grant', 'expiresIn', 'scope', 'audience']);
    assert.equal(JSON.parse(JSON.stringify(grant)).grant, 'GRANT.JWT.VALUE');
});

test('request maps an answer without expires_in and scope to null', async () => {
    const { access_token, issued_token_type, token_type } = GRANT_ANSWER;
    const { mod } = auth([json(200, { access_token, issued_token_type, token_type })]);
    const grant = await mod.requestWorkloadGrant('agent-token', AUDIENCE);
    assert.equal(grant.expiresIn, null);
    assert.equal(grant.scope, null);
});

test('request takes scopes as a list or a string', async () => {
    const { mod, calls } = auth([json(200, GRANT_ANSWER), json(200, GRANT_ANSWER), json(200, GRANT_ANSWER)]);

    await mod.requestWorkloadGrant('agent-token', AUDIENCE, { scopes: ['b', 'a'] });
    assert.equal(calls[0].form.scope, 'b a');
    await mod.requestWorkloadGrant('agent-token', AUDIENCE, { scopes: 'a b' });
    assert.equal(calls[1].form.scope, 'a b');
    await mod.requestWorkloadGrant('agent-token', AUDIENCE, { scopes: [] });
    assert.equal('scope' in calls[2].form, false);
});

test('the audience is sent as given', async () => {
    const { mod, calls } = auth([json(200, GRANT_ANSWER)]);

    const grant = await mod.requestWorkloadGrant('agent-token', 'https://Auth.Tickets.example/');

    assert.equal(calls[0].form.audience, 'https://Auth.Tickets.example/');
    assert.equal(grant.audience, 'https://Auth.Tickets.example/');
});

test('request needs a token and an audience', async () => {
    for (const [token, audience] of [['', AUDIENCE], ['agent-token', ''], [null, AUDIENCE], ['agent-token', null], [undefined, AUDIENCE], ['agent-token', undefined]]) {
        const { mod, calls } = auth([json(200, GRANT_ANSWER)]);
        await assert.rejects(mod.requestWorkloadGrant(token, audience), LumoAuthValidationError);
        assert.equal(calls.length, 0);
    }
});

test('a refusal reaches the caller unchanged', async () => {
    const description = 'This agent gets no Workload Authorization Grant for this authorization server.';
    const { mod, calls } = auth([json(400, { error: 'invalid_target', error_description: description })]);

    await assert.rejects(mod.requestWorkloadGrant('agent-token', AUDIENCE), (e) => {
        assert.ok(e instanceof LumoAuthApiError);
        assert.equal(e.code, 'invalid_target');
        assert.equal(e.statusCode, 400);
        assert.equal(e.message, description);
        assert.deepEqual(e.body, { error: 'invalid_target', error_description: description });
        return true;
    });
    assert.equal(calls.length, 1, 'a refusal is not retried');
});

test('a spent budget is the budget error', async () => {
    const { mod } = auth([json(429, { error: 'budget_exceeded', error_description: 'The agent budget is spent.' })]);
    await assert.rejects(mod.requestWorkloadGrant('agent-token', AUDIENCE), LumoAuthBudgetExceededError);
});

test('request with DPoP sends a proof without ath and retries once on a nonce', async () => {
    const signer = await WebCryptoDpopSigner.create(DPOP_PEM);
    const { mod, calls } = auth([NONCE, json(200, GRANT_ANSWER)]);

    const grant = await mod.requestWorkloadGrant('agent-token', AUDIENCE, { dpop: signer });

    assert.equal(grant.grant, 'GRANT.JWT.VALUE');
    assert.equal(calls.length, 2);
    const [first, second] = calls.map((call) => decodeJws(call.headers.DPoP).payload);
    assert.equal(first.htu, TOKEN_URL);
    assert.equal(first.htm, 'POST');
    assert.equal('ath' in first, false);
    assert.equal(second.nonce, 'n-1');
    for (const call of calls) assertNoCredentials(call);
    assert.deepEqual(calls[1].form, calls[0].form);
});

test('a second nonce challenge is an error, not a third request', async () => {
    const signer = await WebCryptoDpopSigner.create(DPOP_PEM);
    const { mod, calls } = auth([NONCE, NONCE, json(200, GRANT_ANSWER)]);
    await assert.rejects(mod.requestWorkloadGrant('agent-token', AUDIENCE, { dpop: signer }), (e) => e.code === 'use_dpop_nonce');
    assert.equal(calls.length, 2);
});

test("the module's own DPoP signer is not used: the proof is the agent's", async () => {
    const own = await WebCryptoDpopSigner.create(DPOP_PEM);
    const { mod, calls } = auth([json(200, GRANT_ANSWER), json(200, TOKEN_ANSWER)], { dpop: own });

    await mod.requestWorkloadGrant('agent-token', AUDIENCE);
    await mod.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE);

    assert.equal(calls.length, 2);
    for (const call of calls) assert.equal('DPoP' in call.headers, false);
});

// ── Redeem ────────────────────────────────────────────────────────────

test('redeem takes the grant object', async () => {
    const { mod, calls } = auth([json(200, GRANT_ANSWER), json(200, TOKEN_ANSWER), json(200, TOKEN_ANSWER)]);
    const form = {
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: 'GRANT.JWT.VALUE',
        resource: RESOURCE,
    };

    // The result of a request, as it came back.
    const grant = await mod.requestWorkloadGrant('agent-token', AUDIENCE);
    const answer = await mod.redeemWorkloadGrant(grant, RESOURCE);
    assert.equal(answer.access_token, 'at-resource');
    assert.deepEqual(calls[1].form, form);

    // And an object of the same shape.
    await mod.redeemWorkloadGrant({ grant: 'GRANT.JWT.VALUE', expiresIn: 300, scope: null, audience: AUDIENCE }, RESOURCE);
    assert.deepEqual(calls[2].form, form);
});

test('redeem takes scopes as a list or a string', async () => {
    const { mod, calls } = auth([json(200, TOKEN_ANSWER), json(200, TOKEN_ANSWER), json(200, TOKEN_ANSWER)]);

    await mod.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE, { scopes: ['b', 'a'] });
    assert.equal(calls[0].form.scope, 'b a');
    await mod.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE, { scopes: 'a b' });
    assert.equal(calls[1].form.scope, 'a b');
    await mod.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE, { scopes: [] });
    assert.deepEqual(Object.keys(calls[2].form), ['grant_type', 'assertion', 'resource']);
});

test('redeem needs a grant and one resource', async () => {
    const empty = { grant: '', expiresIn: null, scope: null, audience: AUDIENCE };
    for (const [assertion, resource] of [['', RESOURCE], ['GRANT.JWT.VALUE', ''], [null, RESOURCE], ['GRANT.JWT.VALUE', null], [undefined, RESOURCE], [empty, RESOURCE], [{}, RESOURCE]]) {
        const { mod, calls } = auth([json(200, TOKEN_ANSWER)]);
        await assert.rejects(mod.redeemWorkloadGrant(assertion, resource), LumoAuthValidationError);
        await assert.rejects(mod.redeemWorkloadGrant(assertion, resource, { tokenEndpoint: ELSEWHERE }), LumoAuthValidationError);
        assert.equal(calls.length, 0);
    }
});

test('redeem is not retried after a refusal, and the grant is not in the error', async () => {
    for (const tokenEndpoint of [undefined, ELSEWHERE]) {
        const { mod, calls } = auth([json(400, { error: 'invalid_grant', error_description: 'The assertion was already used.' }), json(200, TOKEN_ANSWER)]);

        await assert.rejects(mod.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE, { tokenEndpoint }), (e) => {
            assert.ok(e instanceof LumoAuthApiError);
            assert.equal(e.code, 'invalid_grant');
            assert.equal(e.message, 'The assertion was already used.');
            assert.equal(errorText(e).includes('GRANT.JWT.VALUE'), false);
            return true;
        });
        assert.equal(calls.length, 1);
    }
});

test('redeem with DPoP signs for the endpoint it posts to', async () => {
    const signer = await WebCryptoDpopSigner.create(DPOP_PEM);
    const { mod, calls } = auth([NONCE, json(200, { ...TOKEN_ANSWER, token_type: 'DPoP' })]);

    const answer = await mod.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE, { dpop: signer, tokenEndpoint: ELSEWHERE });

    assert.equal(answer.token_type, 'DPoP');
    assert.equal(calls.length, 2);
    const proofs = calls.map((call) => decodeJws(call.headers.DPoP).payload);
    assert.equal(proofs[0].htu, ELSEWHERE);
    assert.equal(proofs[0].htm, 'POST');
    assert.equal('ath' in proofs[0], false);
    assert.equal(proofs[1].nonce, 'n-1');
    // The same grant on the retry: the server does not spend it on a nonce challenge.
    assert.deepEqual(calls.map((call) => call.form.assertion), ['GRANT.JWT.VALUE', 'GRANT.JWT.VALUE']);
    for (const call of calls) {
        assert.equal(call.url, ELSEWHERE);
        assert.equal(call.init.redirect, 'error');
        assertNoCredentials(call);
    }
});

test('the DPoP proof of a token endpoint with a query names it without the query', async () => {
    const signer = await WebCryptoDpopSigner.create(DPOP_PEM);
    const { mod, calls } = auth([json(200, TOKEN_ANSWER)]);
    await mod.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE, { dpop: signer, tokenEndpoint: 'https://auth.tickets.example:8443/token?tenant=7' });
    assert.equal(calls[0].url, 'https://auth.tickets.example:8443/token?tenant=7');
    assert.equal(decodeJws(calls[0].headers.DPoP).payload.htu, 'https://auth.tickets.example:8443/token');
});

test('redeem on a custom domain uses its token endpoint', async () => {
    const { mod, calls } = auth([json(200, TOKEN_ANSWER)], { baseUrl: undefined, orgId: undefined, customDomain: 'auth.acme.com' });

    await mod.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE);

    assert.equal(calls[0].url, 'https://auth.acme.com/api/v1/oauth/token');
    assert.equal(calls[0].init.redirect, 'manual');
});

test('a token endpoint that could carry the grant elsewhere is refused before any request', async () => {
    const refused = [
        'https://user:secret@auth.tickets.example/oauth/token',
        'https://user@auth.tickets.example/oauth/token',
        'https://@auth.tickets.example/oauth/token',
        'https://:@auth.tickets.example/oauth/token',
        'https://auth.tickets.example@other.example/oauth/token',
        // The scheme is written in lower case: another spelling is refused, never rewritten.
        'HTTPS://auth.tickets.example/oauth/token',
        'Https://auth.tickets.example/oauth/token',
        'httpS://auth.tickets.example/oauth/token',
        'Http://localhost:8000/token',
        'HTTP://127.0.0.1:8000/token',
        // White space and control characters are refused, never trimmed.
        ' https://auth.tickets.example/oauth/token',
        'https://auth.tickets.example/oauth/token ',
        'https://auth.tickets.example/oauth/token\n',
        '\thttps://auth.tickets.example/oauth/token',
        'https://auth.tickets.example/oauth/\ttoken',
        'https://auth.tickets.example/oauth/token\u0000',
        'https://auth.tickets.example/oauth/token\u001f',
        'https://auth.tickets.example/oauth/token\u007f',
        'https://auth.tickets.example/oauth/token?a=b c',
        'https://auth.tickets.example/oauth/token\u00a0',
        'https://auth.tickets .example/oauth/token',
        'https:\\\\auth.tickets.example\\oauth\\token',
        'https://auth.tickets.example\\@other.example/oauth/token',
        'https:auth.tickets.example/oauth/token',
        'https:/auth.tickets.example/oauth/token',
        'https:////auth.tickets.example/oauth/token',
        'http://localhost.tickets.example/oauth/token',
        'http://127.0.0.1.tickets.example/oauth/token',
        'http://[::2]:8000/token',
        'javascript:alert(1)',
        'https://',
        'https://?x',
        42,
        {},
    ];
    for (const url of refused) {
        const { mod, calls } = auth([json(200, TOKEN_ANSWER)]);
        await assert.rejects(
            mod.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE, { tokenEndpoint: url }),
            (e) => e instanceof LumoAuthValidationError && !errorText(e).includes('GRANT.JWT.VALUE') && !errorText(e).includes('secret'),
            `refused: ${JSON.stringify(url)}`,
        );
        assert.equal(calls.length, 0, `never requested: ${JSON.stringify(url)}`);
    }
});

test('a redirect answer of a named token endpoint is an error, not a second request', async () => {
    const redirect = () => new Response(null, { status: 307, headers: { Location: 'https://other.example/token' } });
    const { mod, calls } = auth([redirect, json(200, TOKEN_ANSWER)]);

    await assert.rejects(mod.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE, { tokenEndpoint: ELSEWHERE }), (e) => {
        assert.ok(e instanceof LumoAuthApiError);
        assert.equal(e.statusCode, 307);
        return true;
    });
    assert.equal(calls.length, 1);
});

test('fetch does not follow a redirect with the grant', async () => {
    // Two real servers on the loopback address: the first redirects the POST
    // (307 keeps the method and the body), the second must never be called.
    const seen = [];
    const listen = (handler) =>
        new Promise((done) => {
            const server = createServer(handler).listen(0, '127.0.0.1', () => done(server));
        });
    const target = await listen((req, res) => {
        seen.push(`target ${req.method} ${req.url}`);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(TOKEN_ANSWER));
    });
    const first = await listen((req, res) => {
        seen.push(`first ${req.method} ${req.url}`);
        req.resume();
        res.writeHead(307, { Location: `http://127.0.0.1:${target.address().port}/token` }).end();
    });
    try {
        const mod = new AuthModule({ baseUrl: BASE, orgId: ORG, clientId: 'app-client' });
        await assert.rejects(
            mod.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE, { tokenEndpoint: `http://127.0.0.1:${first.address().port}/token` }),
            (e) => {
                assert.ok(e instanceof LumoAuthNetworkError || e instanceof LumoAuthApiError);
                assert.equal(errorText(e).includes('GRANT.JWT.VALUE'), false);
                return true;
            },
        );
        assert.deepEqual(seen, ['first POST /token']);
    } finally {
        first.closeAllConnections?.();
        target.closeAllConnections?.();
        await Promise.all([first, target].map((server) => new Promise((done) => server.close(done))));
    }
});

test('a failed request names no grant', async () => {
    const mod = new AuthModule({
        baseUrl: BASE,
        orgId: ORG,
        clientId: 'app-client',
        fetch: async () => {
            throw new TypeError('fetch failed');
        },
    });
    for (const call of [
        () => mod.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE),
        () => mod.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE, { tokenEndpoint: ELSEWHERE }),
        () => mod.requestWorkloadGrant('AGENT.TOKEN.VALUE', AUDIENCE),
    ]) {
        await assert.rejects(call(), (e) => {
            assert.ok(e instanceof LumoAuthNetworkError);
            assert.ok(e instanceof LumoAuthError);
            assert.equal(/GRANT\.JWT\.VALUE|AGENT\.TOKEN\.VALUE/.test(errorText(e)), false);
            return true;
        });
    }
});

// ── Exports ───────────────────────────────────────────────────────────

test('the constants are exported', () => {
    assert.deepEqual(WORKLOAD_GRANT, {
        TOKEN_TYPE: 'urn:ietf:params:oauth:token-type:wag',
        ASSERTION_TYPE: 'oauth-wag+jwt',
        GRANT_TYPE: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        GRANT_PROFILE: 'urn:ietf:params:oauth:grant-profile:wag',
    });
});
