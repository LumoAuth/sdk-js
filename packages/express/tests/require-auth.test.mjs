// requireAuth(): only the boolean true of the authorize hook lets a request
// through. Another value denies it, and a hook that throws never does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requireAuth } from '../dist/index.mjs';

async function run(handler, req) {
    const out = { status: 200, body: null, nextCalled: false, nextError: undefined };
    const res = {
        status(code) { out.status = code; return res; },
        json(payload) { out.body = payload; },
        send(payload) { out.body = payload; },
        setHeader() {},
        redirect() {},
    };
    await handler(req, res, (err) => {
        if (err === undefined) out.nextCalled = true;
        else out.nextError = err;
    });
    return out;
}

const signedIn = () => ({ url: '/admin', query: {}, user: { sub: 'u-1' }, session: { __lumoAuth: { tokens: { scope: 'openid reports:read' } } } });

test('no user: 401, and the hook is not asked', async () => {
    let asked = false;
    const out = await run(requireAuth({ authorize: () => { asked = true; return true; } }), { url: '/admin', query: {} });
    assert.equal(out.status, 401);
    assert.equal(out.nextCalled, false);
    assert.equal(asked, false);
});

test('authorize returns true: the request goes on', async () => {
    for (const authorize of [() => true, async () => true]) {
        const out = await run(requireAuth({ authorize }), signedIn());
        assert.equal(out.nextCalled, true);
    }
});

test('authorize returns anything but true: 403', async () => {
    for (const value of [false, undefined, null, 0, 1, 'true', 'yes', {}, [], { allowed: true }]) {
        const out = await run(requireAuth({ authorize: () => value }), signedIn());
        assert.equal(out.nextCalled, false, `value ${JSON.stringify(value)}`);
        assert.equal(out.status, 403);
        assert.deepEqual(out.body, { error: 'forbidden' });
    }
});

test('authorize throws or rejects: the handler does not run, and the error goes to the error handler', async () => {
    const failure = new Error('LumoAuth is not reachable');
    for (const authorize of [() => { throw failure; }, async () => { throw failure; }]) {
        const out = await run(requireAuth({ authorize }), signedIn());
        assert.equal(out.nextCalled, false);
        assert.equal(out.nextError, failure);
    }
});

test('a missing scope is 403 before the hook is asked', async () => {
    let asked = false;
    const out = await run(requireAuth({ scopes: ['reports:write'], authorize: () => { asked = true; return true; } }), signedIn());
    assert.equal(out.status, 403);
    assert.equal(out.body.error, 'insufficient_scope');
    assert.equal(asked, false);
});
