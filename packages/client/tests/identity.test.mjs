// `SessionState.identity` tells a page that the session may belong to another
// person: after a sign-in here or in another tab, not after a renewal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LumoAuthSession, memoryStorageAdapter } from '../dist/index.mjs';

const jwt = (sub, n = 0) => `h.${Buffer.from(JSON.stringify({ sub, n })).toString('base64url')}.s`;
const answer = (token) => ({ access_token: token, token_type: 'Bearer', expires_in: 3600, refresh_token: 'r' });

function tab({ refreshed = jwt('ada', 2), ...options } = {}) {
    return new LumoAuthSession({
        auth: { refreshToken: async () => answer(refreshed) },
        redirectUri: 'https://app.example/callback',
        storage: { ...memoryStorageAdapter(), name: 'sessionStorage', broadcastTokens: true, survivesReload: true },
        ...options,
    });
}
async function until(test) {
    for (let i = 0; i < 100; i++) { if (test()) return; await new Promise((resolve) => setTimeout(resolve, 10)); }
    assert.fail('timed out');
}

test('a sign-in as another person in another tab changes the identity here, without a sign-out between', async () => {
    const [a, b] = [tab(), tab()];
    try {
        await a.hydrate();
        await b.hydrate();
        await a.adopt(answer(jwt('ada')));
        await until(() => b.getSnapshot().isSignedIn);
        const before = b.getSnapshot().identity;
        const states = [];
        b.subscribe(() => states.push(b.getSnapshot()));
        await a.adopt(answer(jwt('bob')));
        await until(() => b.getSnapshot().identity !== before);
        assert.ok(states.every((s) => s.isSignedIn), 'no signed-out state in between: only the identity tells');
        assert.equal(await b.getToken(), jwt('bob'));
    } finally {
        a.dispose();
        b.dispose();
    }
});

test('a renewal keeps the identity; a second sign-in changes it', async (t) => {
    const s = tab({ crossTab: false });
    t.after(() => s.dispose());
    await s.hydrate();
    await s.adopt({ ...answer(jwt('ada')), expires_in: 1 });
    const first = s.getSnapshot().identity;
    assert.ok(first > 0);
    await s.refresh();
    assert.equal(await s.getToken(), jwt('ada', 2));
    assert.equal(s.getSnapshot().identity, first);
    await s.adopt({ access_token: 'opaque', token_type: 'Bearer', expires_in: 3600 });
    assert.notEqual(s.getSnapshot().identity, first);
});

test('nothing of the earlier session stays when another person signs in here', async (t) => {
    const s = tab({ crossTab: false });
    t.after(() => s.dispose());
    await s.hydrate();
    await s.adopt({ ...answer(jwt('ada')), id_token: 'id-of-ada' });
    await s.adopt({ access_token: jwt('bob'), token_type: 'Bearer', expires_in: 3600 });
    assert.equal(s.getTokens().idToken ?? null, null);
    assert.equal(s.getTokens().refreshToken ?? null, null);
});
