// What an application's caller gets when a request to LumoAuth failed
// (sdk-contract/vectors/upstream-failure.json). Here the vector runs
// against the real HTTP client and the real permission check: LumoAuth's
// answer becomes an SDK error, and the error becomes the caller's answer.
// The Express and Next.js packages run the same cases against their guards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
    HttpClient,
    LumoAuthApiError,
    LumoAuthApprovalDeniedError,
    LumoAuthAuthenticationError,
    LumoAuthBudgetExceededError,
    LumoAuthConfigError,
    LumoAuthNetworkError,
    LumoAuthRateLimitError,
    LumoAuthValidationError,
    PermissionsModule,
    logLumoAuthFailure,
    lumoAuthFailureAnswer,
    withoutCredentials,
} from '../dist/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = [process.env.LUMO_SDK_CONTRACT, resolve(HERE, '../../../../sdk-contract')]
    .filter(Boolean)
    .find((d) => existsSync(resolve(d, 'vectors/upstream-failure.json')));
const skip = !CONTRACT && 'sdk-contract not found';
const vector = CONTRACT ? JSON.parse(readFileSync(resolve(CONTRACT, 'vectors/upstream-failure.json'), 'utf8')) : { cases: [], error_bodies: {} };

/** A `fetch` that answers as the case says LumoAuth answered. */
export function upstreamFetch(upstream) {
    return async (_url, init) => {
        if (upstream.network_error) throw new TypeError('fetch failed');
        if (upstream.timeout) {
            // The SDK's own timeout aborts the request.
            await new Promise((_resolve, reject) => {
                init.signal.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')));
            });
        }
        let body = upstream.body === undefined ? { error: 'error_of_lumoauth', error_description: 'the words of LumoAuth' } : upstream.body;
        // The vector writes a decision as `{allowed}`. LumoAuth's answer also
        // names the permission, and this SDK reads an answer without it as
        // not readable.
        if (typeof body === 'object' && typeof body.allowed === 'boolean') body = { permission: 'document.edit', ...body };
        return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
            status: upstream.status,
            headers: { 'Content-Type': 'application/json', ...(upstream.headers ?? {}) },
        });
    };
}

for (const c of vector.cases) {
    test(`${c.name} (${c.credential}'s credential): the caller gets ${c.caller_status ?? c.caller_status_one_of.join(' or ')}`, { skip }, async () => {
        const http = new HttpClient({
            baseUrl: 'https://app.lumoauth.dev',
            token: c.credential === 'caller' ? 'tok_of_the_caller' : 'lmk_key_of_the_application',
            timeout: 20,
            fetch: upstreamFetch(c.upstream),
        });
        const permissions = new PermissionsModule(http);
        let outcome;
        try {
            outcome = (await permissions.check('document.edit')) === true ? 'pass' : 403;
        } catch (error) {
            const answer = lumoAuthFailureAnswer(error, { credential: c.credential });
            assert.notEqual(answer, null, `an SDK error: ${error}`);
            outcome = answer.status;
            // The answer holds one error code, and nothing of LumoAuth's answer.
            assert.deepEqual(Object.keys(answer.body), ['error']);
            if (vector.error_bodies[String(answer.status)]) assert.deepEqual(answer.body, vector.error_bodies[String(answer.status)]);
            assert.equal(answer.headers['Cache-Control'], 'no-store');
            assert.deepEqual(
                Object.keys(answer.headers).sort(),
                c.caller_headers ? ['Cache-Control', ...Object.keys(c.caller_headers)].sort() : ['Cache-Control'],
            );
            for (const [name, value] of Object.entries(c.caller_headers ?? {})) assert.equal(answer.headers[name], value);
            const sent = JSON.stringify([answer.body, answer.headers]);
            assert.ok(!sent.includes('the words of LumoAuth') && !sent.includes('error_of_lumoauth'));
            // The reason is for the log, and holds no credential.
            assert.ok(answer.reason.length > 0);
            assert.ok(!answer.reason.includes('lmk_key_of_the_application') && !answer.reason.includes('tok_of_the_caller'));
        }
        if (c.caller_status_one_of) assert.ok(c.caller_status_one_of.includes(outcome), String(outcome));
        else assert.equal(outcome, c.caller_status);
    });
}

test('errors that are not in the table: a configuration error and a foreign error are passed on, the rest never pass', () => {
    assert.equal(lumoAuthFailureAnswer(new LumoAuthConfigError('no API key')), null);
    assert.equal(lumoAuthFailureAnswer(new Error('database down')), null);
    assert.equal(lumoAuthFailureAnswer(Object.assign(new Error('x'), { statusCode: 401 })), null);
    for (const value of [null, undefined, 'text', 401, {}]) assert.equal(lumoAuthFailureAnswer(value), null);

    assert.equal(lumoAuthFailureAnswer(new LumoAuthValidationError('Unexpected response', [])).status, 502);
    assert.equal(lumoAuthFailureAnswer(new LumoAuthApprovalDeniedError('denied', 'apr_1')).status, 403);
    assert.equal(lumoAuthFailureAnswer(new LumoAuthApiError('conflict', 'grant_used', 409)).status, 502);
    assert.equal(lumoAuthFailureAnswer(new LumoAuthApiError('odd', 'API_ERROR', 302)).status, 502);
    assert.equal(lumoAuthFailureAnswer(new LumoAuthNetworkError('down')).status, 503);
    // A budget error is a 429 of LumoAuth.
    const budget = lumoAuthFailureAnswer(new LumoAuthBudgetExceededError('budget', undefined, 30));
    assert.equal(budget.status, 503);
    assert.equal(budget.headers['Retry-After'], '30');
    // Retry-After only as a whole number of seconds.
    for (const retryAfter of [undefined, 1.5, -1, NaN, '7', 1e9]) {
        assert.equal('Retry-After' in lumoAuthFailureAnswer(new LumoAuthRateLimitError('slow', retryAfter)).headers, false, String(retryAfter));
    }
    // The default is the application's credential: a 401 of LumoAuth is never the caller's 401.
    assert.equal(lumoAuthFailureAnswer(new LumoAuthAuthenticationError()).status, 502);
    assert.equal(lumoAuthFailureAnswer(new LumoAuthAuthenticationError(), { credential: 'caller' }).status, 401);

    // An error of a second copy of the SDK is known by the name of its class.
    class Copy extends Error {
        constructor() {
            super('Invalid API key');
            this.name = 'LumoAuthAuthenticationError';
            this.code = 'AUTHENTICATION_ERROR';
            this.statusCode = 401;
        }
    }
    assert.equal(lumoAuthFailureAnswer(new Copy()).status, 502);
    // The access-token verifier speaks about the caller's token.
    const verifier = Object.assign(new Error('expired'), { name: 'AccessTokenError', code: 'invalid_token', statusCode: 401 });
    assert.equal(lumoAuthFailureAnswer(verifier).status, 401);
    const keys = Object.assign(new Error('keys'), { name: 'AccessTokenError', code: 'jwks_fetch_failed', statusCode: 503 });
    assert.equal(lumoAuthFailureAnswer(keys).status, 503);
});

test('the reason for the log is one line without a credential, and it is written once', () => {
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJl';
    const error = new LumoAuthApiError(
        `refused\nINFO forged line\r\nAuthorization: Bearer abc.def-123 key lmk_live_0123456789 agent agk_secret_value ${jwt} https://x.test/cb?code=SplxlOBeZQQYbYS6WxSbIA&state=1 client_secret=s3cr3t`,
        'invalid_request',
        400,
    );
    const answer = lumoAuthFailureAnswer(error);
    for (const secret of ['abc.def-123', 'lmk_live_0123456789', 'agk_secret_value', jwt, 'SplxlOBeZQQYbYS6WxSbIA', 's3cr3t']) {
        assert.ok(!answer.reason.includes(secret), secret);
    }
    assert.ok(!/[\r\n]/.test(answer.reason));
    assert.match(answer.reason, /^LumoAuthApiError invalid_request \(LumoAuth status 400\): refused INFO forged line/);
    assert.ok(withoutCredentials('x'.repeat(1000)).length <= 301);

    const lines = [];
    logLumoAuthFailure(answer, 'requireAuth', (line) => lines.push(line));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[lumoauth\] requireAuth: answered 502 server_error\. LumoAuthApiError/);
    // `false` writes nothing, and a logger that throws changes nothing.
    logLumoAuthFailure(answer, 'requireAuth', false);
    logLumoAuthFailure(answer, 'requireAuth', () => {
        throw new Error('log is full');
    });
});

test('a complete 2xx answer that is not JSON is a validation error, and an interrupted answer is a network error', async () => {
    const notJson = new HttpClient({ baseUrl: 'https://app.lumoauth.dev', token: 't', fetch: async () => new Response('<html>', { status: 200 }) });
    await assert.rejects(notJson.get('/api/v1/x'), (error) => error instanceof LumoAuthValidationError && /not JSON/.test(error.message));
    const cut = new HttpClient({
        baseUrl: 'https://app.lumoauth.dev',
        token: 't',
        fetch: async () => ({
            ok: true,
            status: 200,
            headers: new Headers(),
            text: async () => {
                throw new TypeError('terminated');
            },
        }),
    });
    await assert.rejects(cut.get('/api/v1/x'), LumoAuthNetworkError);
});
