// <SignInButton>, <SignUpButton>, <SignOutButton> with children: one control
// in the page, one action for each click or key press.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { renderToString } from 'react-dom/server';
import { LumoAuthProvider, SignIn, SignInButton, SignOutButton, SignUpButton } from '../dist/index.mjs';
import { CONTROL_SELECTOR, clickActivates, keyActivates } from './.build/activation.mjs';

const render = (element) => renderToString(h(LumoAuthProvider, { domain: 'https://app.lumoauth.dev', orgId: 'acme-corp', clientId: 'spa-1', redirectUri: 'https://app.example.com/auth/callback', crossTab: false }, element));
const Fancy = () => h('button', null, 'Log in');

test('a control as the child is the only control', () => {
    for (const Button of [SignInButton, SignUpButton, SignOutButton]) {
        for (const child of [h('button', null, 'Go'), h('a', { href: '/x' }, 'Go'), h('div', null, h('button', null, 'Go')), h(Fancy)]) {
            const html = render(h(Button, null, child));
            assert.doesNotMatch(html, /role="button"|tabindex/i, html);
        }
    }
});

test('plain content gets the role and the tab stop of a button', () => {
    for (const child of ['Log in', h('strong', null, 'Log in')]) {
        assert.match(render(h(SignInButton, null, child)), /^<span role="button" tabindex="0">/i);
    }
});

/** A chain of elements, outermost first; `is` says which selector groups an element matches. */
function chain(...kinds) {
    const nodes = kinds.map((kind, i) => ({
        kind,
        matches: (selector) => (selector === CONTROL_SELECTOR ? kind.includes('control') : kind.includes('disabled')),
        closest(selector) { for (let j = i; j >= 0; j--) if (nodes[j].matches(selector)) return nodes[j]; return null; },
    }));
    const at = kinds.indexOf('wrapper');
    const wrapper = Object.assign(nodes[at], {
        querySelector: (selector) => nodes.slice(at + 1).find((n) => n.matches(selector)) ?? null,
        contains: (n) => nodes.indexOf(n) >= at,
    });
    return { nodes, wrapper };
}

test('which clicks count', () => {
    const click = (i, ...kinds) => { const { nodes, wrapper } = chain(...kinds); return clickActivates(nodes[i], wrapper); };
    assert.equal(click(2, 'page', 'wrapper', 'text'), true, 'plain content');
    assert.equal(click(3, 'page', 'wrapper', 'control', 'icon'), true, 'inside the control');
    assert.equal(click(2, 'page', 'wrapper', 'control disabled', 'icon'), false, 'a disabled control');
    assert.equal(click(2, 'page', 'wrapper', 'box', 'control'), false, 'next to the control');
    assert.equal(click(2, 'control', 'wrapper', 'text'), true, 'a control around the wrapper is not its child');
    assert.equal(click(2, 'control', 'wrapper', 'box', 'control'), false);
});

test('a key counts once, on the wrapper only', () => {
    const self = {};
    assert.equal(keyActivates({ key: 'Enter', target: self, currentTarget: self }), true);
    assert.equal(keyActivates({ key: ' ', target: self, currentTarget: self }), true);
    assert.equal(keyActivates({ key: 'Enter', repeat: true, target: self, currentTarget: self }), false);
    assert.equal(keyActivates({ key: 'Enter', target: {}, currentTarget: self }), false, 'the key press of a control inside');
    assert.equal(keyActivates({ key: 'a', target: self, currentTarget: self }), false);
});

test('social buttons: a label of the app, the known names, and no protocol name', () => {
    const html = render(h(SignIn, { socialProviders: ['google', 'oidc', { provider: 'acme-oidc', label: 'Acme <b>' }, { provider: 'github' }] }))
        .replaceAll('<!-- -->', '');
    assert.match(html, /Continue with Google</);
    assert.match(html, /Continue with single sign-on</);
    assert.match(html, /Continue with Acme &lt;b&gt;</);
    assert.match(html, /Continue with GitHub</);
    assert.doesNotMatch(html, /Oidc/);
});
