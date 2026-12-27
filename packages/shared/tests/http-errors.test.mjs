// HttpClient status → typed-error mapping (the shared taxonomy contract).
import { test } from 'node:test';
import assert from 'node:assert';
import {
    HttpClient,
    LumoAuthApiError,
    LumoAuthAuthenticationError,
    LumoAuthAuthError,
    LumoAuthPermissionDeniedError,
    LumoAuthNotFoundError,
    LumoAuthRateLimitError,
    LumoAuthBudgetExceededError,
} from '../dist/index.mjs';

function clientReturning(status, body = { error: 'nope' }, headers = {}) {
    return new HttpClient({
        baseUrl: 'https://app.lumoauth.dev',
        token: 'tok',
        fetch: async () =>
            new Response(JSON.stringify(body), {
                status,
                headers: { 'Content-Type': 'application/json', ...headers },
            }),
    });
}

test('401 → LumoAuthAuthenticationError (an ApiError subclass)', async () => {
    await assert.rejects(clientReturning(401).get('/x'), (err) => {
        assert.ok(err instanceof LumoAuthAuthenticationError);
        assert.ok(err instanceof LumoAuthAuthError, 'deprecated alias still matches');
        assert.ok(err instanceof LumoAuthApiError, 'auth errors are API errors now');
        assert.equal(err.code, 'AUTHENTICATION_ERROR');
        assert.equal(err.statusCode, 401);
        return true;
    });
});

test('401: the message is the description that LumoAuth sent, and the default without one', async () => {
    const why = 'The access token was issued for another resource: its audience names another API.';
    await assert.rejects(clientReturning(401, { error: 'invalid_token', error_description: why }).get('/x'), (err) => {
        assert.ok(err instanceof LumoAuthAuthenticationError);
        assert.equal(err.message, why);
        assert.equal(err.code, 'AUTHENTICATION_ERROR');
        assert.equal(err.body.error, 'invalid_token');
        return true;
    });
    for (const body of [{ error: 'invalid_token' }, { error: 'invalid_token', error_description: '' }, { error: 'invalid_token', error_description: 7 }]) {
        await assert.rejects(clientReturning(401, body).get('/x'), (err) => {
            assert.ok(err instanceof LumoAuthAuthenticationError);
            assert.match(err.message, /^Authentication failed/);
            return true;
        });
    }
});

test('403 → LumoAuthPermissionDeniedError', async () => {
    await assert.rejects(clientReturning(403).get('/x'), (err) => {
        assert.ok(err instanceof LumoAuthPermissionDeniedError);
        assert.equal(err.code, 'PERMISSION_DENIED');
        return true;
    });
});

test('403 scope refusal → requiredScopes from details.required_scopes', async () => {
    const body = {
        error: 'forbidden',
        message: 'Insufficient scope: this API key is missing a required scope',
        status: 403,
        details: { required_scopes: ['authz:read'], granted_scopes: ['admin:users:read'] },
    };
    await assert.rejects(clientReturning(403, body).get('/api/v1/authz/permissions'), (err) => {
        assert.ok(err instanceof LumoAuthPermissionDeniedError);
        assert.deepStrictEqual(err.requiredScopes, ['authz:read']);
        return true;
    });
});

test('the message of a refusal has the code and the reason; the class, the code and the status stay', async () => {
    for (const status of [400, 403, 404, 409, 429]) {
        const { constructor, code } = await clientReturning(status, { error: 'refused' }).get('/x').catch((e) => e);
        for (const [body, message] of [
            [{ error: 'refused' }, 'refused'],
            [{ error: 'refused', error_description: 'The agent is suspended.', message: 'other' }, 'refused: The agent is suspended.'],
            [{ error: 'refused', message: 'The agent is suspended.' }, 'refused: The agent is suspended.'],
            [{ error: 'refused', error_description: '', message: 7, detail: 'refused' }, 'refused'],
            [{ message: 'The agent is suspended.' }, 'The agent is suspended.'],
        ]) {
            const err = await clientReturning(status, body).get('/x').catch((e) => e);
            assert.equal(err.message, message);
            assert.deepEqual([err.constructor, err.code, err.statusCode, err.body], [constructor, code, status, body]);
        }
    }
});

test('plain 403 → empty requiredScopes', async () => {
    await assert.rejects(clientReturning(403, { error: 'nope' }).get('/x'), (err) => {
        assert.deepStrictEqual(err.requiredScopes, []);
        return true;
    });
    assert.deepStrictEqual(new LumoAuthPermissionDeniedError().requiredScopes, []);
});

test('404 → LumoAuthNotFoundError', async () => {
    await assert.rejects(clientReturning(404).get('/x'), (err) => {
        assert.ok(err instanceof LumoAuthNotFoundError);
        assert.equal(err.code, 'NOT_FOUND');
        return true;
    });
});

test('429 → LumoAuthRateLimitError with Retry-After', async () => {
    await assert.rejects(
        clientReturning(429, { error: 'slow down' }, { 'Retry-After': '17' }).get('/x'),
        (err) => {
            assert.ok(err instanceof LumoAuthRateLimitError);
            assert.equal(err.code, 'RATE_LIMITED');
            assert.equal(err.retryAfter, 17);
            return true;
        },
    );
});

test('other 4xx/5xx stay LumoAuthApiError with the body code', async () => {
    await assert.rejects(
        clientReturning(500, { error: 'boom', code: 'SERVER_ON_FIRE' }).get('/x'),
        (err) => {
            assert.equal(err.constructor.name, 'LumoAuthApiError');
            assert.equal(err.code, 'SERVER_ON_FIRE');
            assert.equal(err.statusCode, 500);
            return true;
        },
    );
});

test('429 budget_exceeded → LumoAuthBudgetExceededError, still a LumoAuthRateLimitError', async () => {
    // The server's body (AgentBudgetExceededException) and a body with `code`.
    for (const body of [
        { error: 'budget_exceeded', error_description: 'Agent budget exceeded' },
        { code: 'budget_exceeded', message: 'Agent budget exceeded' },
    ]) {
        await assert.rejects(clientReturning(429, body, { 'Retry-After': '120' }).post('/orgs/acme/api/v1/agents/ask', {}), (err) => {
            assert.ok(err instanceof LumoAuthBudgetExceededError);
            assert.ok(err instanceof LumoAuthRateLimitError, 'code that catches the rate-limit error keeps working');
            assert.ok(err instanceof LumoAuthApiError);
            assert.equal(err.name, 'LumoAuthBudgetExceededError');
            assert.equal(err.code, 'BUDGET_EXCEEDED');
            assert.equal(err.statusCode, 429);
            assert.equal(err.retryAfter, 120);
            assert.deepStrictEqual(err.body, body);
            return true;
        });
    }
});

test('a plain 429 keeps the status mapping; budget_exceeded is the budget error whatever the status', async () => {
    await assert.rejects(clientReturning(429, { error: 'rate_limited' }).get('/x'), (err) => {
        assert.ok(err instanceof LumoAuthRateLimitError);
        assert.ok(!(err instanceof LumoAuthBudgetExceededError));
        return true;
    });
    // sdk-contract errors.json body_code_semantics: "whatever the HTTP status".
    await assert.rejects(clientReturning(403, { error: 'budget_exceeded' }).get('/x'), (err) => {
        assert.ok(err instanceof LumoAuthBudgetExceededError);
        return true;
    });
});

test('body codes of OAuth answers decide the class whatever the status', async () => {
    for (const status of [400, 401]) {
        await assert.rejects(clientReturning(status, { error: 'invalid_client', error_description: 'Client authentication failed' }).get('/x'), (err) => {
            assert.ok(err instanceof LumoAuthAuthenticationError, `invalid_client ${status}`);
            assert.equal(err.code, 'AUTHENTICATION_ERROR');
            assert.equal(err.statusCode, status, 'the real status is kept');
            assert.equal(err.body.error, 'invalid_client');
            return true;
        });
    }
    for (const code of ['unauthorized_client', 'access_denied']) {
        for (const status of [400, 403]) {
            await assert.rejects(clientReturning(status, { error: code }).get('/x'), (err) => {
                assert.ok(err instanceof LumoAuthPermissionDeniedError, `${code} ${status}`);
                assert.equal(err.code, 'PERMISSION_DENIED');
                assert.equal(err.statusCode, status);
                assert.equal(err.body.error, code);
                return true;
            });
        }
    }
    // `code` wins over `error` (api_error_body_fields.code).
    await assert.rejects(clientReturning(400, { code: 'access_denied', error: 'something_else' }).get('/x'), LumoAuthPermissionDeniedError);
    await assert.rejects(clientReturning(400, { error: 'invalid_grant' }).get('/x'), (err) => err.constructor === LumoAuthApiError);
});

test('LumoAuthBudgetExceededError keeps its constructor (message, budget)', () => {
    const err = new LumoAuthBudgetExceededError('spent', { limit: 10 });
    assert.equal(err.message, 'spent');
    assert.deepStrictEqual(err.budget, { limit: 10 });
    assert.equal(err.code, 'BUDGET_EXCEEDED');
    assert.equal(err.statusCode, 429);
    assert.equal(new LumoAuthBudgetExceededError().message, 'Agent budget exceeded.');
});

test('Retry-After as an HTTP date (RFC 9110) is turned into seconds', async () => {
    const inTwoMinutes = new Date(Date.now() + 120_000).toUTCString();
    await assert.rejects(clientReturning(429, { error: 'slow down' }, { 'Retry-After': inTwoMinutes }).get('/x'), (err) => {
        assert.ok(err instanceof LumoAuthRateLimitError);
        // The date has whole-second precision: 119 or 120 seconds from now.
        assert.ok(err.retryAfter >= 118 && err.retryAfter <= 120, `got ${err.retryAfter}`);
        return true;
    });
    const past = new Date(Date.now() - 60_000).toUTCString();
    await assert.rejects(clientReturning(429, { error: 'budget_exceeded' }, { 'Retry-After': past }).get('/x'), (err) => {
        assert.ok(err instanceof LumoAuthBudgetExceededError);
        assert.equal(err.retryAfter, 0, 'a date in the past means: now');
        return true;
    });
});

test('a Retry-After that is neither seconds nor a date is left out', async () => {
    for (const value of ['soon', '-5', '1.5', '']) {
        await assert.rejects(clientReturning(429, { error: 'slow down' }, { 'Retry-After': value }).get('/x'), (err) => {
            assert.equal(err.retryAfter, undefined, JSON.stringify(value));
            return true;
        });
    }
});

test('the three HTTP date formats are read as GMT', async () => {
    const { retryAfterSeconds } = await import('../dist/index.mjs');
    const at = new Date(Date.now() + 3_600_000);
    at.setUTCMilliseconds(0);
    const pad = (n) => String(n).padStart(2, '0');
    const day = at.toUTCString().slice(0, 3);
    const mon = at.toUTCString().slice(8, 11);
    const time = `${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}:${pad(at.getUTCSeconds())}`;
    const forms = [
        at.toUTCString(),                                                            // IMF-fixdate
        `${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][at.getUTCDay()]}, ${pad(at.getUTCDate())}-${mon}-${String(at.getUTCFullYear()).slice(2)} ${time} GMT`, // RFC 850
        `${day} ${mon} ${String(at.getUTCDate()).padStart(2, ' ')} ${time} ${at.getUTCFullYear()}`, // asctime
    ];
    for (const value of forms) {
        const seconds = retryAfterSeconds(new Headers({ 'Retry-After': value }));
        assert.ok(seconds >= 3598 && seconds <= 3600, `${value}: ${seconds}`);
    }
});
