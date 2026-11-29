// The sign-out rule for the apps' own sign-out routes (pass 3): a GET signs
// out at once only when it is not cross-site (Sec-Fetch-Site same-origin or
// none); otherwise the route answers with a confirmation page. A POST signs
// out only from the app's own origin (or a listed trusted one).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signOutDecision, signOutConfirmationPage, signOutAllowedOrigins, LumoAuthConfigError } from '../dist/index.mjs';

const APP = 'https://app.example.com';

test('GET signs out only for same-origin or none; anything else gets the confirmation page', () => {
    assert.equal(signOutDecision({ method: 'GET', fetchSite: 'same-origin', appOrigin: APP }), 'sign-out');
    assert.equal(signOutDecision({ method: 'GET', fetchSite: 'none', appOrigin: APP }), 'sign-out');
    assert.equal(signOutDecision({ method: 'HEAD', fetchSite: 'same-origin', appOrigin: APP }), 'sign-out');
    for (const fetchSite of ['cross-site', 'same-site', undefined, null, '', 'bogus']) {
        assert.equal(signOutDecision({ method: 'GET', fetchSite, appOrigin: APP }), 'confirm', String(fetchSite));
        assert.equal(signOutDecision({ method: 'HEAD', fetchSite, appOrigin: APP }), 'confirm', String(fetchSite));
    }
    // A GET's Origin header does not count: a link carries none.
    assert.equal(signOutDecision({ method: 'GET', origin: APP, appOrigin: APP }), 'confirm');
});

test('POST signs out when Origin is the app origin, or, without Origin (or Origin: null), when Sec-Fetch-Site is same-origin', () => {
    assert.equal(signOutDecision({ method: 'POST', origin: APP, appOrigin: APP }), 'sign-out');
    assert.equal(signOutDecision({ method: 'POST', origin: 'https://APP.example.com:443', appOrigin: APP }), 'sign-out');
    assert.equal(signOutDecision({ method: 'POST', fetchSite: 'same-origin', appOrigin: APP }), 'sign-out');
    assert.equal(signOutDecision({ method: 'POST', origin: 'https://evil.example', fetchSite: 'cross-site', appOrigin: APP }), 'refuse');
    assert.equal(signOutDecision({ method: 'POST', origin: 'https://evil.example', fetchSite: 'same-origin', appOrigin: APP }), 'refuse', 'Origin decides when it is there');
    assert.equal(signOutDecision({ method: 'POST', origin: 'http://app.example.com', appOrigin: APP }), 'refuse', 'another scheme is another origin');
    // Origin: null (a page with Referrer-Policy: no-referrer) counts as no Origin.
    assert.equal(signOutDecision({ method: 'POST', origin: 'null', appOrigin: APP }), 'refuse');
    assert.equal(signOutDecision({ method: 'POST', origin: 'null', fetchSite: 'same-origin', appOrigin: APP }), 'sign-out');
    assert.equal(signOutDecision({ method: 'POST', origin: 'null', fetchSite: 'cross-site', appOrigin: APP }), 'refuse');
    assert.equal(signOutDecision({ method: 'POST', origin: 'null', fetchSite: 'same-site', appOrigin: APP }), 'refuse');
    assert.equal(signOutDecision({ method: 'POST', appOrigin: APP }), 'refuse', 'no Origin, no Sec-Fetch-Site');
    assert.equal(signOutDecision({ method: 'POST', fetchSite: 'none', appOrigin: APP }), 'refuse');
    assert.equal(signOutDecision({ method: 'POST', origin: APP }), 'refuse', 'no known app origin');
    assert.equal(signOutDecision({ method: 'PUT', origin: APP, fetchSite: 'same-origin', appOrigin: APP }), 'refuse');
});

test('trusted origins: a POST from a listed origin signs out; a GET from it still gets the page', () => {
    const allowedOrigins = signOutAllowedOrigins(['https://portal.example.com/', 'HTTPS://Admin.Example.com:443'], 'test');
    assert.deepEqual(allowedOrigins, ['https://portal.example.com', 'https://admin.example.com']);
    assert.equal(signOutDecision({ method: 'POST', origin: 'https://portal.example.com', fetchSite: 'same-site', appOrigin: APP, allowedOrigins }), 'sign-out');
    assert.equal(signOutDecision({ method: 'POST', origin: 'https://admin.example.com', appOrigin: APP, allowedOrigins }), 'sign-out');
    assert.equal(signOutDecision({ method: 'POST', origin: 'https://other.example.com', appOrigin: APP, allowedOrigins }), 'refuse');
    assert.equal(signOutDecision({ method: 'GET', fetchSite: 'same-site', appOrigin: APP, allowedOrigins }), 'confirm');
    for (const bad of [['https://portal.example.com/path'], ['portal.example.com'], ['*'], ['null'], ['ftp://x.example'], 'https://a.example']) {
        assert.throws(() => signOutAllowedOrigins(bad, 'test'), LumoAuthConfigError, JSON.stringify(bad));
    }
    assert.deepEqual(signOutAllowedOrigins(undefined, 'test'), []);
});

test('the confirmation page: one sentence, a button that POSTs to the same address, no-store and framing refused', () => {
    const page = signOutConfirmationPage();
    assert.equal(page.status, 200);
    assert.equal(page.headers['Content-Type'], 'text/html; charset=utf-8');
    assert.equal(page.headers['Cache-Control'], 'no-store');
    assert.equal(page.headers['X-Frame-Options'], 'DENY');
    assert.equal(page.headers['X-Content-Type-Options'], 'nosniff');
    // With no-referrer Chromium sends Origin: null on the button's POST, which the rule refuses.
    assert.equal(page.headers['Referrer-Policy'], 'same-origin');
    assert.match(page.headers['Content-Security-Policy'], /frame-ancestors 'none'/);
    assert.match(page.headers['Content-Security-Policy'], /default-src 'none'/);
    assert.doesNotMatch(page.headers['Content-Security-Policy'], /form-action/, 'the POST answers with a redirect to LumoAuth');
    assert.match(page.body, /<form method="post">/);
    assert.doesNotMatch(page.body, /action=/, 'the form posts to the address of the page, query included');
    assert.match(page.body, /<button type="submit">Sign out<\/button>/);
    assert.doesNotMatch(page.body, /<script/i);
});
