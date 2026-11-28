// sdk-contract errors.json body_code_map: an OAuth answer's body code decides
// the class whatever the status. invalid_client (401, or 400 from an older
// server) is LumoAuthAuthenticationError; unauthorized_client and
// access_denied (400, or 403 from an older server) are
// LumoAuthPermissionDeniedError; budget_exceeded is the budget error. Every
// SDK path that reads an OAuth answer follows it; the server's code stays in
// `body`, the real status in `statusCode`. Other OAuth errors stay a
// LumoAuthApiError with the server's code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    AuthModule,
    DelegationModule,
    McpModule,
    LumoAuthApiError,
    LumoAuthAuthenticationError,
    LumoAuthBudgetExceededError,
    LumoAuthNotFoundError,
    LumoAuthPermissionDeniedError,
    LumoAuthRateLimitError,
    errorFromBodyCode,
} from '../dist/index.mjs';

const BASE = 'https://app.lumoauth.dev';
const INVALID_CLIENT = { error: 'invalid_client', error_description: 'Client authentication failed' };
const answer = (status, body, headers = {}) => async () =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Basic realm="OAuth"', ...headers } });

const isAuthenticationError = (e) => {
    assert.ok(e instanceof LumoAuthAuthenticationError, `${e?.constructor?.name}: ${e?.message}`);
    assert.ok(e instanceof LumoAuthApiError);
    assert.equal(e.code, 'AUTHENTICATION_ERROR');
    assert.equal(e.body.error, 'invalid_client');
    return true;
};

test('errorFromBodyCode(): the four body codes on any status, nothing else', () => {
    assert.ok(errorFromBodyCode(401, INVALID_CLIENT, 'm') instanceof LumoAuthAuthenticationError);
    assert.ok(errorFromBodyCode(400, INVALID_CLIENT, 'm') instanceof LumoAuthAuthenticationError);
    assert.equal(errorFromBodyCode(400, INVALID_CLIENT, 'm').statusCode, 400);
    assert.ok(errorFromBodyCode(429, { error: 'budget_exceeded' }, 'm', 5) instanceof LumoAuthBudgetExceededError);
    for (const status of [400, 403]) {
        for (const code of ['unauthorized_client', 'access_denied']) {
            const e = errorFromBodyCode(status, { error: code }, 'm');
            assert.ok(e instanceof LumoAuthPermissionDeniedError, `${code} ${status}`);
            assert.equal(e.statusCode, status);
        }
    }
    assert.equal(errorFromBodyCode(400, { error: 'invalid_grant' }, 'm'), undefined);
    assert.equal(errorFromBodyCode(401, 'not json', 'm'), undefined);
});

test('unauthorized_client and access_denied on 400 and 403 are the same class at the token endpoint', async () => {
    for (const code of ['unauthorized_client', 'access_denied']) {
        for (const status of [400, 403]) {
            const auth = new AuthModule({ baseUrl: BASE, orgId: 'acme', clientId: 'web', fetch: answer(status, { error: code, error_description: 'refused' }) });
            await assert.rejects(auth.exchangeCodeForTokens({ code: 'c', codeVerifier: 'v', redirectUri: 'https://app/cb' }), (e) => {
                assert.ok(e instanceof LumoAuthPermissionDeniedError, `${code} ${status}`);
                assert.equal(e.statusCode, status);
                assert.equal(e.message, 'refused');
                assert.equal(e.body.error, code);
                return true;
            });
        }
    }
});

test('the code exchange, refresh and other AuthModule calls', async () => {
    for (const status of [400, 401]) {
        const auth = new AuthModule({ baseUrl: BASE, orgId: 'acme', clientId: 'web', fetch: answer(status, INVALID_CLIENT) });
        await assert.rejects(auth.exchangeCodeForTokens({ code: 'c', codeVerifier: 'v', redirectUri: 'https://app/cb', clientSecret: 'wrong' }), isAuthenticationError);
        await assert.rejects(auth.refreshToken('rt'), isAuthenticationError);
    }
    const refused = new AuthModule({ baseUrl: BASE, orgId: 'acme', clientId: 'web', fetch: answer(400, { error: 'invalid_grant', error_description: 'Code expired' }) });
    await assert.rejects(refused.exchangeCodeForTokens({ code: 'c', codeVerifier: 'v', redirectUri: 'https://app/cb' }), (e) => {
        assert.equal(e.constructor, LumoAuthApiError);
        assert.equal(e.code, 'invalid_grant');
        assert.equal(e.message, 'Code expired');
        return true;
    });
});

test('the MCP token exchange', async () => {
    const mcp = new McpModule({ baseUrl: BASE, orgId: 'acme', token: () => 'agent-tok', fetch: answer(401, INVALID_CLIENT) });
    await assert.rejects(mcp.getToken('https://mcp.example.com/mcp'), isAuthenticationError);
    const other = new McpModule({ baseUrl: BASE, orgId: 'acme', token: () => 'agent-tok', fetch: answer(400, { error: 'invalid_target' }) });
    await assert.rejects(other.getToken('https://mcp.example.com/mcp'), (e) => e.constructor === LumoAuthApiError && e.code === 'invalid_target');
});

test('the delegation exchange', async () => {
    const delegation = new DelegationModule({
        baseUrl: BASE,
        orgId: 'acme',
        clientId: 'client_app',
        clientSecret: 'wrong',
        clientAuthentication: 'client_secret_basic',
        agentToken: () => 'actor-tok',
        fetch: answer(401, INVALID_CLIENT),
    });
    delegation.setUserToken('s1', 'user-tok');
    await assert.rejects(delegation.exchange('s1'), isAuthenticationError);
});

test('the delegation exchange: access_denied on 400 or 403 is the permission error with the delegation hint', async () => {
    for (const status of [400, 403]) {
        const delegation = new DelegationModule({
            baseUrl: BASE,
            orgId: 'acme',
            clientId: 'agt_1',
            agentToken: () => 'actor-tok',
            fetch: answer(status, { error: 'access_denied', error_description: 'Agent is not authorized to act on behalf of users' }),
        });
        delegation.setUserToken('s1', 'user-tok');
        await assert.rejects(delegation.exchange('s1'), (e) => {
            assert.ok(e instanceof LumoAuthPermissionDeniedError, `status ${status}`);
            assert.equal(e.statusCode, status);
            assert.match(e.message, /may not be allowed to act on behalf of users/);
            return true;
        });
    }
});

test('other answers of an OAuth endpoint follow the status map: 401, 403, 404, 429 with Retry-After', async () => {
    const cases = [
        [401, { error: 'invalid_token', error_description: 'Invalid token' }, LumoAuthAuthenticationError],
        [403, { error: 'forbidden' }, LumoAuthPermissionDeniedError],
        [404, { error: 'not_found' }, LumoAuthNotFoundError],
        [429, { error: 'too_many_requests', error_description: 'Rate limit exceeded' }, LumoAuthRateLimitError],
    ];
    for (const [status, body, Cls] of cases) {
        const auth = new AuthModule({ baseUrl: BASE, orgId: 'acme', clientId: 'web', fetch: answer(status, body, { 'Retry-After': '42' }) });
        await assert.rejects(auth.refreshToken('rt'), (e) => {
            assert.ok(e instanceof Cls, `${status}: ${e.constructor.name}`);
            assert.equal(e.statusCode, status);
            assert.deepEqual(e.body, body);
            if (status === 429) assert.equal(e.retryAfter, 42);
            return true;
        });
    }
    // A 400 keeps the server's code (invalid_grant, invalid_request, invalid_scope, …).
    const auth = new AuthModule({ baseUrl: BASE, orgId: 'acme', clientId: 'web', fetch: answer(400, { error: 'invalid_scope' }) });
    await assert.rejects(auth.refreshToken('rt'), (e) => e.constructor === LumoAuthApiError && e.code === 'invalid_scope');
});
