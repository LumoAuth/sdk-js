// LumoAgent#tokenForUser: the token exchange for a user of an outside
// identity provider, against a stand-in token endpoint. The request must be
// exactly the one of the contract: the grant, the user's JWT as subject token
// with the JWT type, optional scope, at most one resource, and the agent as
// the existing on-behalf-of exchange names it (actor token and DPoP proof).
// Also: `subject_origin` in the verified claims and in the principal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';

import {
    DpopProofSigner,
    JwksCache,
    LumoAgent,
    LumoAuthApiError,
    LumoAuthValidationError,
    createBearerAuthenticator,
    verifyAccessToken,
} from '../dist/index.mjs';

const BASE = 'https://auth.acme.test';
const ORG = 'acme';
const TOKEN_URL = `${BASE}/orgs/${ORG}/api/v1/oauth/token`;
const EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** A JWT as an outside identity provider issues it. The stand-in endpoint does not verify it. */
const USER_JWT = `${b64({ alg: 'RS256', kid: 'idp-1' })}.${b64({ iss: 'https://idp.example', sub: 'user_2aB' })}.c2lnbmF0dXJl`;

function json(body, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function headerOf(init, name) {
    const headers = new Headers(init?.headers);
    return headers.get(name);
}

/** An agent whose token endpoint records every request and answers the exchange with `answer`. */
function agentWith({ answer = () => json({ access_token: 'delegated-tok', token_type: 'DPoP', expires_in: 600, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token' }), dpop } = {}) {
    const requests = [];
    const fetchFn = async (url, init) => {
        const body = new URLSearchParams(String(init?.body ?? ''));
        requests.push({ url: String(url), method: init?.method, body, dpop: headerOf(init, 'DPoP'), authorization: headerOf(init, 'Authorization') });
        if (body.get('grant_type') === 'client_credentials') return json({ access_token: 'agent-tok', token_type: dpop ? 'DPoP' : 'Bearer', expires_in: 3600 });
        return answer(body);
    };
    const agent = new LumoAgent({ baseUrl: BASE, orgId: ORG, clientId: 'agt_1', clientSecret: 's', fetch: fetchFn, ...(dpop ? { dpop } : {}) });
    const exchanges = () => requests.filter((request) => request.body.get('grant_type') === EXCHANGE);
    return { agent, requests, exchanges };
}

test('tokenForUser sends the exchange of the contract and returns the access token', async () => {
    const signer = DpopProofSigner.generate();
    const { agent, exchanges } = agentWith({ dpop: signer });

    const token = await agent.tokenForUser({ subjectToken: USER_JWT, scope: 'invoices:read refunds:create', resource: 'https://api.acme.test' });
    assert.equal(token, 'delegated-tok');

    assert.equal(exchanges().length, 1);
    const [request] = exchanges();
    assert.equal(request.url, TOKEN_URL);
    assert.equal(request.method, 'POST');
    assert.deepEqual(Object.fromEntries(request.body), {
        grant_type: EXCHANGE,
        subject_token: USER_JWT,
        subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
        // The agent, as the existing on-behalf-of exchange names it.
        actor_token: 'agent-tok',
        actor_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        scope: 'invoices:read refunds:create',
        resource: 'https://api.acme.test',
    });
    // One resource only.
    assert.equal(request.body.getAll('resource').length, 1);
    // The proof of the agent's key, for this endpoint.
    const proof = JSON.parse(Buffer.from(request.dpop.split('.')[1], 'base64url').toString());
    assert.equal(proof.htm, 'POST');
    assert.equal(proof.htu, TOKEN_URL);
});

test('scope and resource are optional, and a list of scopes is joined', async () => {
    const { agent, exchanges } = agentWith();
    await agent.tokenForUser({ subjectToken: USER_JWT });
    assert.deepEqual([...exchanges()[0].body.keys()].sort(), ['actor_token', 'actor_token_type', 'grant_type', 'subject_token', 'subject_token_type']);
    assert.equal(exchanges()[0].dpop, null, 'no proof without a signer');

    await agent.tokenForUser({ subjectToken: USER_JWT, scope: ['invoices:read', 'refunds:create'] });
    assert.equal(exchanges()[1].body.get('scope'), 'invoices:read refunds:create');

    await agent.tokenForUser({ subjectToken: USER_JWT, scope: '' });
    assert.equal(exchanges()[2].body.has('scope'), false);
});

test('each call makes its own request, also two calls at the same time for two users', async () => {
    const other = `${b64({ alg: 'RS256' })}.${b64({ iss: 'https://idp.example', sub: 'user_other' })}.c2ln`;
    const { agent, exchanges } = agentWith({ answer: (body) => json({ access_token: `for:${body.get('subject_token') === USER_JWT ? 'first' : 'second'}`, token_type: 'Bearer', expires_in: 600 }) });
    const [first, second] = await Promise.all([agent.tokenForUser({ subjectToken: USER_JWT }), agent.tokenForUser({ subjectToken: other })]);
    assert.equal(first, 'for:first');
    assert.equal(second, 'for:second');
    assert.equal(exchanges().length, 2);
    // Nothing of the two calls stays in the agent.
    assert.equal(JSON.stringify(agent).includes('user_other'), false);
    assert.equal(agent.delegation.hasDelegation('token-for-user'), false);
});

test('a value that is not a JWT, a wrong scope and an empty resource are refused before any request', async () => {
    const { agent, requests } = agentWith();
    for (const subjectToken of [undefined, null, '', '   ', 'opaque-token', 'a.b', 'a.b.c.d', 'a b.c.d', 42]) {
        await assert.rejects(() => agent.tokenForUser({ subjectToken }), (error) => error instanceof LumoAuthValidationError && !String(error.message).includes('opaque-token'), String(subjectToken));
    }
    await assert.rejects(() => agent.tokenForUser(undefined), LumoAuthValidationError);
    await assert.rejects(() => agent.tokenForUser({ subjectToken: USER_JWT, scope: 7 }), LumoAuthValidationError);
    await assert.rejects(() => agent.tokenForUser({ subjectToken: USER_JWT, scope: ['a', 1] }), LumoAuthValidationError);
    await assert.rejects(() => agent.tokenForUser({ subjectToken: USER_JWT, resource: '' }), LumoAuthValidationError);
    await assert.rejects(() => agent.tokenForUser({ subjectToken: USER_JWT, resource: ['https://a.example', 'https://b.example'] }), LumoAuthValidationError);
    assert.equal(requests.length, 0);
});

test('a refusal is an OAuth error with its description and its error_uri', async () => {
    const refusal = {
        error: 'invalid_grant',
        error_description: 'The issuer of the subject token is not registered for this organization.',
        error_uri: 'https://docs.lumoauth.dev/errors/external-issuer-unknown',
    };
    const { agent } = agentWith({ answer: () => json(refusal, 400) });
    const error = await agent.tokenForUser({ subjectToken: USER_JWT }).then(() => null, (e) => e);
    assert.ok(error instanceof LumoAuthApiError);
    assert.equal(error.code, 'invalid_grant');
    assert.equal(error.statusCode, 400);
    assert.equal(error.body.error_description, refusal.error_description);
    assert.equal(error.body.error_uri, refusal.error_uri);
    assert.match(error.message, /not registered/);
    // The user's token is in no message.
    assert.equal(String(error.message).includes(USER_JWT), false);
});

// ─── subject_origin in the verified claims ────────────────────────────

const ISSUER = 'https://app.lumoauth.dev/orgs/acme/api/v1';
const RESOURCE = 'https://api.acme.test';
const issuerKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const JWKS = { keys: [{ ...issuerKey.publicKey.export({ format: 'jwk' }), kid: 'key-1', use: 'sig', alg: 'ES256' }] };

function mint(extra) {
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: ISSUER, sub: 'usr_ext_1', aud: RESOURCE, iat: now, nbf: now - 60, exp: now + 600, jti: `at-${Math.random()}`, act: { sub: 'agent_agt_1' }, ...extra };
    const input = `${b64({ typ: 'at+jwt', alg: 'ES256', kid: 'key-1' })}.${b64(claims)}`;
    return `${input}.${cryptoSign('sha256', Buffer.from(input), { key: issuerKey.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

test('the verifier returns subject_origin, and the principal has it as subjectOrigin', async () => {
    const origin = { iss: 'https://idp.example', sub: 'user_2aB' };
    const token = mint({ subject_origin: origin });
    const claims = await verifyAccessToken(token, { issuer: ISSUER, resource: RESOURCE, jwks: JWKS });
    assert.deepEqual(claims.subject_origin, origin);
    assert.equal(claims.sub, 'usr_ext_1');

    const authenticator = createBearerAuthenticator({
        audience: RESOURCE,
        issuer: ISSUER,
        jwksCache: new JwksCache(async (url) =>
            String(url).endsWith('/openid-configuration') ? Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` }) : Response.json(JWKS),
        ),
    });
    const result = await authenticator.authenticate({ method: 'GET', url: `${RESOURCE}/invoices`, authorization: `Bearer ${token}` });
    assert.equal(result.ok, true);
    assert.deepEqual(result.principal.subjectOrigin, origin);
    assert.equal(result.principal.act.sub, 'agent_agt_1');

    // Without the claim, and with a claim of another shape, it is null.
    for (const extra of [{}, { subject_origin: 'https://idp.example' }, { subject_origin: { iss: 'https://idp.example' } }, { subject_origin: { iss: '', sub: 'x' } }]) {
        const plain = await authenticator.authenticate({ method: 'GET', url: `${RESOURCE}/invoices`, authorization: `Bearer ${mint(extra)}` });
        assert.equal(plain.ok, true);
        assert.equal(plain.principal.subjectOrigin, null);
    }
});

// The shared cases of sdk-contract/vectors/token-for-user.json, which the
// Python SDK runs too. They are skipped when the contract checkout is absent.
{
    const { existsSync, readFileSync } = await import('node:fs');
    const { dirname, resolve } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const { LumoAuthConfigError } = await import('../dist/index.mjs');
    const here = dirname(fileURLToPath(import.meta.url));
    const contract = [process.env.LUMO_SDK_CONTRACT, resolve(here, '../../../../sdk-contract')].find(
        (dir) => dir && existsSync(resolve(dir, 'vectors/token-for-user.json')),
    );
    const skip = !contract && 'sdk-contract not found';
    const vector = contract ? JSON.parse(readFileSync(resolve(contract, 'vectors/token-for-user.json'), 'utf8')) : null;

    /** An agent whose own access token is the one of the vector. */
    function vectorAgent(answer) {
        const requests = [];
        const fetchFn = async (url, init) => {
            const body = new URLSearchParams(String(init?.body ?? ''));
            requests.push({ body, authorization: headerOf(init, 'Authorization') });
            if (body.get('grant_type') === 'client_credentials') return json({ access_token: 'AGENT_ACCESS_TOKEN', token_type: 'Bearer', expires_in: 3600 });
            return answer();
        };
        const agent = new LumoAgent({ baseUrl: BASE, orgId: ORG, clientId: 'agt_1', clientSecret: 's', fetch: fetchFn });
        return { agent, exchanges: () => requests.filter((request) => request.body.get('grant_type') === EXCHANGE) };
    }
    const optionsOf = (input) => ({
        subjectToken: input.subject_token,
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        ...(input.resource !== undefined ? { resource: input.resource } : {}),
    });

    test('contract: the request form of the vector, and the access token as the result', { skip }, async () => {
        for (const name of ['request', 'request_minimal']) {
            const c = vector.cases[name];
            const { agent, exchanges } = vectorAgent(() => json(vector.cases.request.answer));
            const token = await agent.tokenForUser(optionsOf(c.input));
            assert.equal(token, vector.cases.request.result.access_token, name);
            const [sent] = exchanges();
            // The form is the whole request: no other member, no client credential.
            assert.deepEqual(Object.fromEntries(sent.body), c.form, name);
            assert.equal(sent.authorization, null, name);
        }
        for (const name of ['request_scope_string', 'request_scope_string_of_two']) {
            const c = vector.cases[name];
            const { agent, exchanges } = vectorAgent(() => json(vector.cases.request.answer));
            await agent.tokenForUser(optionsOf(c.input));
            assert.equal(exchanges()[0].body.get('scope'), c.scope, name);
        }
    });

    test('contract: a refusal keeps the text and the address that LumoAuth sent', { skip }, async () => {
        const c = vector.cases.refused;
        const { agent } = vectorAgent(() => json(c.answer, c.status));
        await assert.rejects(agent.tokenForUser(optionsOf(vector.cases.request.input)), (error) => {
            assert.ok(error instanceof LumoAuthApiError);
            assert.equal(error.statusCode, c.result.status);
            assert.equal(error.code, c.result.code);
            assert.equal(error.message, c.result.message);
            assert.equal(error.body.error_uri, c.result.error_uri);
            return true;
        });
    });

    test('contract: an answer without an access token is an error', { skip }, async () => {
        const c = vector.cases.no_token_in_answer;
        const { agent } = vectorAgent(() => json(c.answer, c.status));
        await assert.rejects(agent.tokenForUser(optionsOf(vector.cases.request.input)), LumoAuthValidationError);
    });

    test('contract: each invalid input is refused before any request', { skip }, async () => {
        for (const { input, why } of vector.invalid_input) {
            const { agent, exchanges } = vectorAgent(() => json(vector.cases.request.answer));
            await assert.rejects(agent.tokenForUser(optionsOf(input)), LumoAuthValidationError, why);
            assert.equal(exchanges().length, 0, why);
        }
    });

    test('contract: an agent with an API key has no access token, and the key is never sent', { skip }, async () => {
        const sent = [];
        const agent = new LumoAgent({ baseUrl: BASE, orgId: ORG, apiKey: 'agk_example_key', fetch: async (url, init) => (sent.push(String(init?.body ?? '')), json({})) });
        await assert.rejects(agent.tokenForUser({ subjectToken: 'OUTSIDE.USER.JWT' }), LumoAuthConfigError);
        assert.deepEqual(sent, []);
    });

    test('contract: subject_origin is typed only as an object with two non-empty strings', { skip }, async () => {
        const authenticator = createBearerAuthenticator({
            audience: RESOURCE,
            issuer: ISSUER,
            jwksCache: new JwksCache(async (url) =>
                String(url).endsWith('/openid-configuration') ? Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` }) : Response.json(JWKS),
            ),
        });
        const read = async (extra) => {
            const token = mint(extra);
            const claims = await verifyAccessToken(token, { issuer: ISSUER, resource: RESOURCE, jwks: JWKS });
            const result = await authenticator.authenticate({ method: 'GET', url: `${RESOURCE}/invoices`, authorization: `Bearer ${token}` });
            assert.equal(result.ok, true);
            return { claims, principal: result.principal };
        };
        for (const c of vector.claim_cases.typed) {
            const { claims, principal } = await read({ sub: c.claims.sub, act: c.claims.act, subject_origin: c.claims.subject_origin });
            assert.deepEqual(claims.subject_origin, c.subject_origin);
            assert.deepEqual(principal.subjectOrigin, c.subject_origin);
        }
        for (const c of vector.claim_cases.not_typed) {
            const { claims, principal } = await read(c.subject_origin === null ? {} : { subject_origin: c.subject_origin });
            assert.equal(claims.subject_origin, undefined, c.why);
            assert.equal(principal.subjectOrigin, null, c.why);
        }
    });
}
