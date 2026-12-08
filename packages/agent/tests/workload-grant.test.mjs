// Workload Authorization Grant on the agent client:
// LumoAgent.requestWorkloadGrant() asks LumoAuth for a grant with the
// agent's own token (it signs in first when it holds none), and
// LumoAgent.redeemWorkloadGrant() presents a grant at a token endpoint. The
// request carries a DPoP proof only when the agent's token is DPoP-bound;
// redeem carries one whenever the agent has a signer. Neither call sends the
// agent's client ID, secret or client assertion.
//
// The contract tests read sdk-contract/vectors/workload-grant.json and are
// skipped when the contract is not checked out next to sdk-js
// (LUMO_SDK_CONTRACT overrides the location).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { inspect } from 'node:util';

import * as sdk from '../dist/index.mjs';

const { LumoAgent, ClientAssertionSigner, DpopProofSigner, WORKLOAD_GRANT, LumoAuthApiError, LumoAuthAuthenticationError, LumoAuthConfigError, LumoAuthValidationError } = sdk;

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
const SIGN_IN = { access_token: 'at-1', token_type: 'Bearer', expires_in: 3600 };

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = [process.env.LUMO_SDK_CONTRACT, resolve(HERE, '../../../../sdk-contract')]
    .filter(Boolean)
    .find((d) => existsSync(resolve(d, 'routes.json')));
const VECTOR = CONTRACT ? JSON.parse(readFileSync(resolve(CONTRACT, 'vectors/workload-grant.json'), 'utf8')) : {};
const needsContract = { skip: !CONTRACT && 'sdk-contract not found' };

// The agent reads these when an option is left out: the tests name every option.
for (const name of ['LUMOAUTH_URL', 'LUMOAUTH_ORG_ID', 'LUMOAUTH_CUSTOM_DOMAIN', 'AGENT_CLIENT_ID', 'AGENT_CLIENT_SECRET', 'AGENT_PRIVATE_KEY', 'AGENT_KEY_ID']) {
    delete process.env[name];
}

const json = (status, body, headers = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const part = (jwt, index) => JSON.parse(Buffer.from(jwt.split('.')[index], 'base64url').toString());

/** A LumoAgent whose fetch answers from a list and records every request. */
function agentWith(answers, config = {}) {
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
        return next;
    };
    const agent = new LumoAgent({ baseUrl: BASE, orgId: ORG, clientId: 'agt_client', clientSecret: 'agt_secret', fetch, ...config });
    return { agent, calls };
}

function assertNoCredentials(call) {
    const names = Object.keys(call.headers).map((name) => name.toLowerCase());
    assert.equal(names.includes('authorization'), false, 'no Authorization header');
    assert.equal(names.includes('x-api-key'), false, 'no API key');
    for (const field of ['client_id', 'client_secret', 'client_assertion', 'client_assertion_type']) {
        assert.equal(field in call.form, false, `no ${field}`);
    }
}

// ── The contract ──────────────────────────────────────────────────────

test('the methods of the contract exist on the agent client', needsContract, () => {
    for (const [key, spec] of Object.entries(VECTOR.methods)) {
        const [cls, method] = spec.agent.js.split('.');
        assert.equal(typeof sdk[cls].prototype[method], 'function', `${key}: ${spec.agent.js}`);
    }
});

test('the constants of the contract are exported from the agent package', needsContract, () => {
    for (const [key, spec] of Object.entries(VECTOR.constants)) {
        const [object, member] = spec.names.js.split('.');
        assert.equal(sdk[object][member], spec.value, `${key}: ${spec.names.js}`);
    }
});

test('the agent sends the forms of the contract', needsContract, async () => {
    const request = VECTOR.cases.request_with_scopes;
    const redeem = VECTOR.cases.redeem_elsewhere;
    const { agent, calls } = agentWith([
        json(200, { ...SIGN_IN, access_token: request.input.subject_token }),
        json(200, request.answer),
        json(200, redeem.answer),
    ]);

    const grant = await agent.requestWorkloadGrant(request.input.audience, { scopes: request.input.scopes });
    const token = await agent.redeemWorkloadGrant(redeem.input.assertion, redeem.input.resource, {
        scopes: redeem.input.scopes,
        tokenEndpoint: redeem.input.token_endpoint,
    });

    assert.equal(calls.length, 3);
    assert.equal(calls[1].url, TOKEN_URL);
    assert.deepEqual(calls[1].form, request.form);
    assert.deepEqual(
        { grant: grant.grant, expires_in: grant.expiresIn, scope: grant.scope, audience: grant.audience },
        request.result,
    );
    assert.equal(calls[2].url, redeem.url);
    assert.deepEqual(calls[2].form, redeem.form);
    assert.equal(calls[2].init.redirect, 'error');
    assert.deepEqual(token, redeem.answer);
    assertNoCredentials(calls[1]);
    assertNoCredentials(calls[2]);
});

// ── The agent client ──────────────────────────────────────────────────

test('the agent signs in and requests a grant with its own token', async () => {
    const { agent, calls } = agentWith([json(200, SIGN_IN), json(200, GRANT_ANSWER)]);

    const grant = await agent.requestWorkloadGrant(AUDIENCE, { scopes: ['tickets:read'] });

    assert.equal(grant.grant, 'GRANT.JWT.VALUE');
    assert.equal(grant.audience, AUDIENCE);
    assert.equal(inspect(grant).includes('GRANT.JWT.VALUE'), false, 'a grant is a credential: not in a log line');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].form.grant_type, 'client_credentials');
    assert.equal(calls[1].method, 'POST');
    assert.equal(calls[1].url, TOKEN_URL);
    assert.deepEqual(calls[1].form, {
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        requested_token_type: WAG,
        audience: AUDIENCE,
        subject_token: 'at-1',
        subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        scope: 'tickets:read',
    });
    assertNoCredentials(calls[1]);
    assert.equal('DPoP' in calls[1].headers, false);
});

test('the agent reuses the token it holds', async () => {
    const { agent, calls } = agentWith([json(200, SIGN_IN), json(200, GRANT_ANSWER), json(200, GRANT_ANSWER)]);

    await agent.requestWorkloadGrant(AUDIENCE);
    await agent.requestWorkloadGrant(AUDIENCE);

    assert.equal(calls.length, 3, 'one sign-in, then one request per grant (a grant is never cached)');
    assert.deepEqual(calls.map((call) => call.form.grant_type), [
        'client_credentials',
        'urn:ietf:params:oauth:grant-type:token-exchange',
        'urn:ietf:params:oauth:grant-type:token-exchange',
    ]);
});

test('the agent cannot request a grant when it cannot sign in', async () => {
    const { agent, calls } = agentWith([json(401, { error: 'invalid_client' })]);

    await assert.rejects(agent.requestWorkloadGrant(AUDIENCE), LumoAuthAuthenticationError);

    assert.equal(calls.length, 1);
});

test('the agent needs an audience', async () => {
    for (const audience of ['', null, undefined]) {
        const { agent, calls } = agentWith([json(200, SIGN_IN), json(200, GRANT_ANSWER)]);
        await assert.rejects(agent.requestWorkloadGrant(audience), LumoAuthValidationError);
        assert.equal(calls.length, 0);
    }
});

test('a refusal of the grant reaches the caller unchanged', async () => {
    const description = 'This agent gets no Workload Authorization Grant for this authorization server.';
    const { agent, calls } = agentWith([json(200, SIGN_IN), json(400, { error: 'invalid_target', error_description: description })]);

    await assert.rejects(agent.requestWorkloadGrant(AUDIENCE), (e) => {
        assert.ok(e instanceof LumoAuthApiError);
        assert.equal(e.code, 'invalid_target');
        assert.equal(e.statusCode, 400);
        assert.equal(e.message, description);
        return true;
    });
    assert.equal(calls.length, 2);
});

test('a DPoP agent proves its key on both calls', async () => {
    const dpop = DpopProofSigner.generate();
    const { agent, calls } = agentWith(
        [json(200, { ...SIGN_IN, token_type: 'DPoP' }), json(200, GRANT_ANSWER), json(200, { ...TOKEN_ANSWER, token_type: 'DPoP' })],
        { clientId: 'agt_1', clientSecret: 's', dpop },
    );

    const grant = await agent.requestWorkloadGrant(AUDIENCE);
    const token = await agent.redeemWorkloadGrant(grant, RESOURCE, { tokenEndpoint: ELSEWHERE });

    const [, requestCall, redeemCall] = calls;
    const requestProof = requestCall.headers.DPoP;
    const redeemProof = redeemCall.headers.DPoP;
    assert.equal(part(requestProof, 1).htu, TOKEN_URL);
    assert.equal('ath' in part(requestProof, 1), false);
    assert.equal(part(redeemProof, 1).htu, ELSEWHERE);
    assert.equal('ath' in part(redeemProof, 1), false);
    assert.deepEqual(part(requestProof, 0).jwk, dpop.jwk);
    assert.deepEqual(part(redeemProof, 0).jwk, dpop.jwk);
    assertNoCredentials(requestCall);
    assertNoCredentials(redeemCall);
    assert.equal(redeemCall.url, ELSEWHERE);
    assert.equal(redeemCall.form.assertion, 'GRANT.JWT.VALUE');
    assert.equal(token.token_type, 'DPoP');
});

test('an agent with a Bearer token sends no proof with the request', async () => {
    // The agent has a key, but the server answered Bearer: the token is not bound.
    const { agent, calls } = agentWith([json(200, SIGN_IN), json(200, GRANT_ANSWER)], { dpop: DpopProofSigner.generate() });

    await agent.requestWorkloadGrant(AUDIENCE);

    assert.equal(calls.length, 2);
    assert.equal('DPoP' in calls[1].headers, false);
});

test('a DPoP agent retries both calls once on a nonce, with the same grant', async () => {
    const nonce = () => json(400, { error: 'use_dpop_nonce' }, { 'DPoP-Nonce': 'n-1' });
    const { agent, calls } = agentWith(
        [json(200, { ...SIGN_IN, token_type: 'DPoP' }), nonce(), json(200, GRANT_ANSWER), nonce(), json(200, TOKEN_ANSWER)],
        { dpop: DpopProofSigner.generate() },
    );

    const grant = await agent.requestWorkloadGrant(AUDIENCE);
    await agent.redeemWorkloadGrant(grant, RESOURCE, { tokenEndpoint: ELSEWHERE });

    assert.equal(calls.length, 5);
    assert.equal(part(calls[2].headers.DPoP, 1).nonce, 'n-1');
    assert.equal(part(calls[4].headers.DPoP, 1).nonce, 'n-1');
    assert.deepEqual([calls[3], calls[4]].map((call) => call.form.assertion), ['GRANT.JWT.VALUE', 'GRANT.JWT.VALUE']);
});

test('the agent redeems at its own organization by default', async () => {
    const { agent, calls } = agentWith([json(200, TOKEN_ANSWER)]);

    const token = await agent.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE, { scopes: 'tickets:read' });

    assert.equal(calls.length, 1, 'no sign-in: the grant is the only credential');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, TOKEN_URL);
    assert.deepEqual(calls[0].form, {
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: 'GRANT.JWT.VALUE',
        resource: RESOURCE,
        scope: 'tickets:read',
    });
    assertNoCredentials(calls[0]);
    assert.equal('DPoP' in calls[0].headers, false);
    assert.deepEqual(token, TOKEN_ANSWER);
});

test('the agent does not retry a refused grant', async () => {
    const { agent, calls } = agentWith([json(400, { error: 'invalid_grant', error_description: 'The assertion was already used.' }), json(200, TOKEN_ANSWER)]);

    await assert.rejects(agent.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE), (e) => {
        assert.ok(e instanceof LumoAuthApiError);
        assert.equal(e.code, 'invalid_grant');
        assert.equal(`${e.message} ${JSON.stringify(e.body)}`.includes('GRANT.JWT.VALUE'), false);
        return true;
    });
    assert.equal(calls.length, 1);
});

test('the agent needs a grant and one resource', async () => {
    for (const [assertion, resource] of [['', RESOURCE], ['GRANT.JWT.VALUE', ''], [null, RESOURCE], ['GRANT.JWT.VALUE', null]]) {
        const { agent, calls } = agentWith([json(200, TOKEN_ANSWER)]);
        await assert.rejects(agent.redeemWorkloadGrant(assertion, resource), LumoAuthValidationError);
        assert.equal(calls.length, 0);
    }
});

test('a private key JWT agent signs no client assertion for the grant calls', async () => {
    const { agent, calls } = agentWith([json(200, SIGN_IN), json(200, GRANT_ANSWER), json(200, TOKEN_ANSWER)], {
        clientSecret: undefined,
        privateKey: ClientAssertionSigner.generate('ES256', 'k1'),
    });

    const grant = await agent.requestWorkloadGrant(AUDIENCE);
    await agent.redeemWorkloadGrant(grant, RESOURCE);

    assert.ok(calls[0].form.client_assertion, 'the sign-in carries the assertion');
    assertNoCredentials(calls[1]);
    assertNoCredentials(calls[2]);
});

test('on a custom domain both calls go to its token endpoint', async () => {
    const { agent, calls } = agentWith([json(200, SIGN_IN), json(200, GRANT_ANSWER), json(200, TOKEN_ANSWER)], {
        baseUrl: undefined,
        orgId: undefined,
        customDomain: 'auth.acme.com',
    });

    await agent.redeemWorkloadGrant(await agent.requestWorkloadGrant(AUDIENCE), RESOURCE);

    assert.deepEqual(calls.map((call) => call.url), Array(3).fill('https://auth.acme.com/api/v1/oauth/token'));
});

test('without an organization the agent says what is missing', async () => {
    const { agent, calls } = agentWith([json(200, SIGN_IN)], { orgId: '' });
    await assert.rejects(agent.requestWorkloadGrant(AUDIENCE), LumoAuthConfigError);
    await assert.rejects(agent.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE), LumoAuthConfigError);
    assert.equal(calls.length, 0);
});

test('the constants are exported', () => {
    assert.deepEqual(WORKLOAD_GRANT, {
        TOKEN_TYPE: 'urn:ietf:params:oauth:token-type:wag',
        ASSERTION_TYPE: 'oauth-wag+jwt',
        GRANT_TYPE: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        GRANT_PROFILE: 'urn:ietf:params:oauth:grant-profile:wag',
    });
});
