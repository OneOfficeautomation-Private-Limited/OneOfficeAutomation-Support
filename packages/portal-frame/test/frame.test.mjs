import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderFrame, treeFromMenu, currentHref, crumbsFor, initials } from '../frame.mjs';

const MENU = [
  { href: '/customers', label: 'Customers', group: 'Customers' },
  { href: '/admin', label: 'Setup', group: 'Admin' },
  { href: '/requests', label: 'Requests', group: 'Licences' },
  { href: '/licences', label: 'Register', group: 'Licences' },
  { href: '/help', label: 'Help centre' },
];

test('the tree: Home, ungrouped items, groups in order, Admin last', () => {
  const t = treeFromMenu(MENU);
  assert.deepEqual(t.map((x) => x.label ?? x.group), ['Home', 'Help centre', 'Customers', 'Licences', 'Admin']);
  assert.deepEqual(t[3].items.map((x) => x.label), ['Requests', 'Register']);
});

test('the current entry is the longest address the path starts with; / only on the home page', () => {
  const t = treeFromMenu(MENU);
  assert.equal(currentHref(t, '/requests/12'), '/requests');
  assert.equal(currentHref(t, '/'), '/');
  assert.equal(currentHref(t, '/nowhere'), null);
  const s = treeFromMenu([{ href: '/items', label: 'All', group: 'Browse' }, { href: '/items?kind=template', label: 'Templates', group: 'Browse' }]);
  assert.equal(currentHref(s, '/items'), '/items');
  assert.equal(currentHref(s, '/items?kind=template&q=x'), '/items?kind=template');
  assert.equal(currentHref(s, '/items?kind=toolkit'), '/items');
});

test('the breadcrumb: portal / group / entry / page title', () => {
  const t = treeFromMenu(MENU);
  assert.deepEqual(crumbsFor(t, '/requests/12', { portal: 'Licenses', title: 'REQ-1' }), [
    { label: 'Licenses', href: '/' }, { label: 'Licences' }, { label: 'Requests', href: '/requests' }, { label: 'REQ-1' }]);
  assert.deepEqual(crumbsFor(t, '/', { portal: 'Licenses', title: 'Home' }), [{ label: 'Licenses' }]);
});

test('signed in: the person at the top, the menu, sign out with the CSRF token; everything escaped', () => {
  const h = renderFrame({ portal: 'Licenses', path: '/requests', title: 'Requests', tree: treeFromMenu(MENU),
    user: { name: 'Asha <Rao>', detail: 'Brightwater · Licence admin' }, accountHref: '/me', signOut: { action: '/signout', csrf: 'tok"1' }, content: '<main id="main">x</main>' });
  assert.match(h, /<span class="of-avatar" aria-hidden="true">A&lt;<\/span>/);
  assert.match(h, /Asha &lt;Rao&gt;/);
  assert.match(h, /Brightwater · Licence admin/);
  assert.match(h, /<a class="of-item" href="\/requests" aria-current="page">Requests<\/a>/);
  assert.match(h, /name="_csrf" value="tok&quot;1"/);
  assert.match(h, /<main id="main">x<\/main>/);
  assert.ok(h.indexOf('of-user') < h.indexOf('of-portal'), 'the person comes before the portal name');
  assert.doesNotMatch(h, /Sign in<\/a>/);
});

test('signed out: a Sign in button where the person would be, no Sign out', () => {
  const h = renderFrame({ portal: 'Store', tree: treeFromMenu([]), user: null, signInHref: '/signin?next=%2Fitems' });
  assert.match(h, /<a class="of-signin" href="\/signin\?next=%2Fitems">Sign in<\/a>/);
  assert.doesNotMatch(h, /Sign out/);
});

test('static sites: the person is read from the sign-in service', () => {
  const h = renderFrame({ portal: 'Docs', userFrom: '/_sso/me', signOut: { href: '/_sso/signout' } });
  assert.match(h, /data-me="\/_sso\/me"/);
  assert.match(h, /href="\/_sso\/signout"/);
});

test('no links to another portal, no inline styles or scripts', () => {
  const h = renderFrame({ portal: 'Licenses', tree: treeFromMenu(MENU), user: { name: 'A' }, helpHref: '/help', logoSrc: '/static/brand/logo.svg',
    search: { action: '/search', name: 'q' } });
  const hosts = [...h.matchAll(/href="https?:\/\/([^/"]+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(hosts)], ['oneofficeautomation.com']);
  assert.doesNotMatch(h, /\sstyle=|<script|\son[a-z]+=/i);
  assert.match(h, /Help for Licenses/);
  assert.match(h, /role="search"/);
});

test('the stylesheet keeps the measured colours', () => {
  const css = readFileSync(new URL('../frame.css', import.meta.url), 'utf8');
  for (const c of ['#1F2A5C', '#C9D3F2', '#8FB8FF', '#1F74C9']) assert.ok(css.includes(c), c);
  assert.equal(initials('asha rao'), 'AR');
});
