// A session of the delegation module belongs to one person. When another
// person's token takes its place, no delegated token of the first one is
// used again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DelegationModule, LumoAuthConfigError, LumoAuthValidationError } from '../dist/index.mjs';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function moduleWith(options = {}) {
    const sent = [];
    let gate = null;
    const delegation = new DelegationModule({
        baseUrl: 'https://app.lumoauth.dev', orgId: 'acme', clientId: 'agt_1', agentToken: () => 'AGENT',
        application: { clientId: 'app', redirectUri: 'https://app.example.com/cb' },
        fetch: async (url, init) => {
            if (!String(url).endsWith('/oauth/token')) { sent.push(init.headers.Authorization ?? init.headers.authorization); return json({}); }
            const form = new URLSearchParams(String(init.body));
            if (form.get('grant_type') === 'authorization_code') return json({ access_token: 'USER-B', expires_in: 3600 });
            const subject = form.get('subject_token');
            if (gate) await gate;
            return json({ access_token: `DELEGATED-${subject}`, expires_in: 3600 });
        },
        ...options,
    });
    return { delegation, sent, hold: (promise) => { gate = promise; } };
}

test('setUserToken() for another person ends the delegated token of the first', async () => {
    const { delegation, sent } = moduleWith();
    delegation.setUserToken('sess', 'USER-A');
    await delegation.request('sess', 'GET', '/api/v1/x');
    delegation.setUserToken('sess', 'USER-B');
    await delegation.request('sess', 'GET', '/api/v1/x');
    assert.deepEqual(sent, ['Bearer DELEGATED-USER-A', 'Bearer DELEGATED-USER-B']);
});

test('a consent of another person ends the delegated token of the first', async () => {
    const { delegation, sent } = moduleWith();
    delegation.setUserToken('sess', 'USER-A');
    await delegation.request('sess', 'GET', '/api/v1/x');
    const consent = await delegation.buildConsentUrl('sess');
    assert.equal(await delegation.handleConsentCallback('sess', 'code', consent.state), true);
    await delegation.request('sess', 'GET', '/api/v1/x');
    assert.deepEqual(sent, ['Bearer DELEGATED-USER-A', 'Bearer DELEGATED-USER-B']);
});

test('an exchange that ends after the person changed is not kept', async () => {
    const { delegation, sent, hold } = moduleWith();
    delegation.setUserToken('sess', 'USER-A');
    let open;
    hold(new Promise((resolve) => { open = resolve; }));
    const late = delegation.exchange('sess').catch(() => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    delegation.setUserToken('sess', 'USER-B');
    open();
    hold(null);
    await late;
    await delegation.request('sess', 'GET', '/api/v1/x');
    assert.deepEqual(sent, ['Bearer DELEGATED-USER-B']);
});

test('an empty user token is refused, and a plain http address gets no token', async () => {
    const { delegation, sent } = moduleWith();
    for (const token of ['', ' ']) assert.throws(() => delegation.setUserToken('sess', token), LumoAuthValidationError);
    assert.throws(() => delegation.setUserToken('sess', 'USER-A\n'), LumoAuthConfigError);
    delegation.setUserToken('sess', 'USER-A');
    await assert.rejects(delegation.request('sess', 'GET', 'http://api.example.com/x'), LumoAuthValidationError);
    assert.equal(sent.length, 0);
    await delegation.request('sess', 'GET', 'http://127.0.0.1:8080/x', { allowedOrigins: ['http://127.0.0.1:8080'] });
    await delegation.request('sess', 'GET', 'https://api.example.com/x', { allowedOrigins: ['https://api.example.com'] });
    assert.equal(sent.length, 2);
});
