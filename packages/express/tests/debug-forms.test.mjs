// The middleware of @lumoauth/express keeps its options in a closure: no
// debug form of a handler shows the client secret.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';

import { lumoAuthMiddleware, requireAuth, requireAccessToken } from '../dist/index.mjs';

const SECRET = 'EXPRESS_CLIENT_SECRET_VALUE';

test('no handler shows the client secret', () => {
    const handlers = {
        lumoAuthMiddleware: lumoAuthMiddleware({ baseUrl: 'https://app.lumoauth.dev', orgId: 'acme', clientId: 'app_client', clientSecret: SECRET, redirectUri: 'http://localhost:3000/auth/callback' }),
        requireAuth: requireAuth(),
        requireAccessToken: requireAccessToken({ audience: 'https://api.example.com', baseUrl: 'https://app.lumoauth.dev', orgId: 'acme' }),
    };
    for (const [name, handler] of Object.entries(handlers)) {
        const text = [inspect(handler, { depth: 8, showHidden: true }), JSON.stringify(handler) ?? '', JSON.stringify({ ...handler }), String(handler.name)].join('\n');
        assert.ok(!text.includes(SECRET), name);
    }
});
