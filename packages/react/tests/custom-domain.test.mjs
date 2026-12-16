// <LumoAuthProvider customDomain="…">: the hosted pages, the context config
// and the client behind the hooks use the organization's custom domain,
// without the /orgs segment and without an organization ID.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
// Built by the test script into tests/.build (the provider is not a dist entry).
import { LumoAuthProvider, useLumoAuthContext } from './.build/provider.mjs';

const BASE = 'https://app.lumoauth.dev';
const DOMAIN = 'https://auth.acme.com';

/**
 * Render the provider on the server and report what it hands its children:
 * the context config, and the address that `signUp()` navigates to
 * (`seen.signUp()` resolves to it).
 */
function render(props) {
    const seen = {};
    function Probe() {
        const ctx = useLumoAuthContext();
        seen.config = ctx.config;
        seen.signUp = async () => {
            globalThis.window = { location: {} };
            try {
                void ctx.signUp({ email: '', password: '' });
                for (let i = 0; i < 100 && !globalThis.window.location.href; i++) await new Promise((r) => setTimeout(r, 5));
                return new URL(globalThis.window.location.href);
            } finally {
                delete globalThis.window;
            }
        };
        return null;
    }
    renderToString(
        createElement(
            LumoAuthProvider,
            { clientId: 'spa-1', redirectUri: 'https://app.example.com/auth/callback', crossTab: false, ...props },
            createElement(Probe),
        ),
    );
    return seen;
}

test('with customDomain, the sign-up request and the config use the domain, without orgId', async () => {
    for (const props of [{ customDomain: 'auth.acme.com' }, { customDomain: DOMAIN, orgId: 'acme-corp', domain: BASE }]) {
        const { config, signUp } = render(props);
        const page = await signUp();
        assert.equal(page.origin + page.pathname, `${DOMAIN}/api/v1/oauth/authorize`);
        assert.equal(page.searchParams.get('client_id'), 'spa-1');
        // The hosted sign-up page, inside an authorization request that comes back.
        assert.equal(page.searchParams.get('prompt'), 'create');
        assert.equal(page.searchParams.get('redirect_uri'), 'https://app.example.com/auth/callback');
        assert.equal(config.domain, DOMAIN, 'components link to the origin in use');
        assert.equal(config.customDomain, DOMAIN);
        assert.equal(config.orgId, props.orgId ?? '');
    }
});

test('without customDomain, the sign-up request goes to the organization on the LumoAuth host', async () => {
    const { config, signUp } = render({ domain: `${BASE}/`, orgId: 'acme-corp' });
    const page = await signUp();
    assert.equal(page.origin + page.pathname, `${BASE}/orgs/acme-corp/api/v1/oauth/authorize`);
    assert.equal(config.domain, `${BASE}/`);
    assert.equal(config.customDomain, undefined);
    assert.equal(config.orgId, 'acme-corp');
});

test('a malformed custom domain, or no address at all, is an error when the provider renders', () => {
    assert.throws(() => render({ customDomain: 'https://auth.acme.com/orgs/acme-corp' }), /customDomain/);
    assert.throws(() => render({}), /baseUrl is required/);
});
