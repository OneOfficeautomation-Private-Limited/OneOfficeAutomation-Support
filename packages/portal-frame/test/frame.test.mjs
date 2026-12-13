import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderFrame, signInButtons, treeFromMenu, currentHref, crumbsFor, initials, railFromCookie, railWidthFromCookie, RAIL_WIDTH } from '../frame.mjs';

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
  assert.match(h, /<a class="of-item" href="\/requests" title="Requests" aria-current="page"><svg[^>]*>.*?<\/svg><span class="of-label">Requests<\/span><\/a>/);
  assert.match(h, /name="_csrf" value="tok&quot;1"/);
  assert.match(h, /<main id="main">x<\/main>/);
  assert.ok(h.indexOf('of-user') < h.indexOf('of-portal'), 'the person comes before the portal name');
  assert.doesNotMatch(h, /Sign in<\/a>/);
});

test('signed out: a Sign in button where the person would be, no Sign out', () => {
  const h = renderFrame({ portal: 'Store', tree: treeFromMenu([]), user: null, signInHref: '/signin?next=%2Fitems' });
  assert.match(h, /<a class="of-signin" href="\/signin\?next=%2Fitems"><svg[^>]*>.*?<\/svg><span class="of-label">Sign in<\/span><\/a>/);
  assert.doesNotMatch(h, /Sign out/);
});

test('static sites: the person is read from the sign-in service', () => {
  const h = renderFrame({ portal: 'Docs', userFrom: '/_sso/me', signOut: { href: '/_sso/signout' } });
  assert.match(h, /data-me="\/_sso\/me"/);
  assert.match(h, /href="\/_sso\/signout"/);
});

test('links to other portals only in More sites, no inline styles or scripts', () => {
  const h = renderFrame({ portal: 'Licenses', tree: treeFromMenu(MENU), user: { name: 'A' }, helpHref: '/help', logoSrc: '/static/brand/logo.svg',
    search: { action: '/search', name: 'q' } });
  const hosts = [...h.matchAll(/href="https?:\/\/([^/"]+)/g)].map((m) => m[1]);
  // the only links to other portals are the More sites menu (all open in a new tab)
  const outside = hosts.filter((x) => x !== 'oneofficeautomation.com');
  const menu = h.slice(h.indexOf('of-sites'), h.indexOf('</details>', h.indexOf('of-sites')));
  for (const x of outside) assert.ok(menu.includes(`https://${x}/`), x);
  assert.equal(outside.length, 6, 'the six portals, once each (none ticked: no site given)');
  assert.equal((menu.match(/target="_blank" rel="noopener"/g) ?? []).length, 7);
  assert.doesNotMatch(h, /\sstyle=|<script|\son[a-z]+=/i);
  assert.match(h, /Help for Licenses/);
  assert.match(h, /role="search"/);
});

test('the stylesheet keeps the measured colours', () => {
  const css = readFileSync(new URL('../frame.css', import.meta.url), 'utf8');
  for (const c of ['#1F2A5C', '#C9D3F2', '#8FB8FF', '#1F74C9']) assert.ok(css.includes(c), c);
  assert.equal(initials('asha rao'), 'AR');
});

test('More sites: all six, the current one ticked and kept in this tab, the main site last', () => {
  const h = renderFrame({ portal: 'Docs', site: 'docs', user: { name: 'A' } });
  const menu = h.slice(h.indexOf('of-sites'), h.indexOf('</details>', h.indexOf('of-sites')));
  assert.deepEqual([...menu.matchAll(/role="menuitem"[^>]*>([^<]+)/g)].map((m) => m[1]), ['Docs', 'Downloads', 'Support', 'Store', 'Partners', 'Licences', 'oneofficeautomation.com']);
  assert.match(menu, /href="\/" aria-current="page">Docs/);
  assert.match(menu, /opens in a new tab/);
});

test('fold and full screen: drawn the way the cookie says, buttons for both', () => {
  assert.equal(railFromCookie('a=1; ooa_rail=folded'), 'folded');
  assert.equal(railFromCookie('ooa_rail=bad'), 'open');
  const h = renderFrame({ portal: 'Store', user: { name: 'A' }, rail: 'folded' });
  assert.match(h, /<div class="ooa-frame" data-rail="folded">/);
  assert.match(h, /data-rail-toggle="folded" aria-pressed="true"/);
  assert.match(h, /data-rail-toggle="hidden"/);
  assert.match(h, /data-rail-set="open"/);
});

test('signed out: Register, Customer or partner sign in, Employee sign in, as the portal chooses', () => {
  const h = renderFrame({ portal: 'Partners', user: null, signIn: [{ kind: 'register', href: '/r' }, { kind: 'customer', href: '/c' }, { kind: 'employee', href: '/e' }] });
  assert.deepEqual([...h.matchAll(/data-kind="(\w+)"><svg[^>]*>.*?<\/svg><span>([^<]+)/g)].map((m) => `${m[1]}:${m[2]}`), ['register:Register', 'customer:Customer or partner sign in', 'employee:Employee sign in']);
  const one = renderFrame({ portal: 'Partners', user: null, signIn: [{ kind: 'customer', href: '/c' }] });
  assert.match(one, /<a class="of-signin" href="\/c">.*Sign in<\/span><\/a>/);
});

test('sign-in page: the buttons only once (in the page), the rail only welcomes; each button has its icon', () => {
  const choices = [{ kind: 'register', href: '/r' }, { kind: 'customer', href: '/c' }, { kind: 'employee', href: '/e' }];
  const h = renderFrame({ portal: 'Partners', user: null, signIn: choices, signInOnPage: true, content: `<main>${signInButtons(choices)}</main>` });
  assert.equal([...h.matchAll(/data-kind="register"/g)].length, 1);
  assert.match(h, /of-welcome-short[^]*Welcome to Partners/);
  assert.equal([...signInButtons(choices).matchAll(/<svg/g)].length, 3);
});

test('the rail edge has a fold button; full screen is a labelled button at the strip right; Privacy and Terms in the footer', () => {
  const h = renderFrame({ portal: 'Store', user: { name: 'A' }, rail: 'folded' });
  assert.match(h, /class="of-edge" data-rail-toggle="folded" aria-pressed="true" aria-label="Open menu"/);
  assert.match(h, /<button type="button" class="of-full"[^>]*><svg[^]*?<span class="of-full-label">Full screen<\/span><\/button>\s*<\/div>/);
  assert.match(h, /<footer class="of-footer">[^]*>Privacy<[^]*>Terms<[^]*oneofficeautomation\.com/);
  assert.doesNotMatch(h.slice(0, h.indexOf('<div class="of-main">')), /Privacy/, 'not in the rail');
});

test('one fold button, half way down the rail edge; no Fold menu entry at the bottom any more', () => {
  const h = renderFrame({ portal: 'Store', user: { name: 'A' } });
  assert.equal([...h.matchAll(/data-rail-toggle="folded"/g)].length, 1);
  assert.doesNotMatch(h, /of-fold/);
  const css = readFileSync(new URL('../frame.css', import.meta.url), 'utf8');
  assert.match(css, /\.of-edge \{[^}]*top: 50%/);
});

test('the line between the rail and the page resizes the rail: a separator, limits, the width kept in a cookie', () => {
  const h = renderFrame({ portal: 'Store', user: { name: 'A' } });
  assert.match(h, /<div class="of-resize" role="separator" aria-orientation="vertical" tabindex="0" aria-controls="of-rail" aria-valuemin="180" aria-valuemax="400" aria-valuenow="252" aria-label="Menu width"/);
  assert.match(h, /<aside class="of-rail" id="of-rail"/);
  assert.equal(railWidthFromCookie('a=1; ooa_rail_w=300'), 300);
  assert.equal(railWidthFromCookie('ooa_rail_w=9999'), RAIL_WIDTH.max);
  assert.equal(railWidthFromCookie('ooa_rail_w=50'), RAIL_WIDTH.min);
  assert.equal(railWidthFromCookie('ooa_rail_w=wide'), null);
  assert.equal(railWidthFromCookie(''), null);
  // frame.js uses the same limits and cookie name
  const js = readFileSync(new URL('../frame.js', import.meta.url), 'utf8');
  assert.ok(js.includes(`{ min: ${RAIL_WIDTH.min}, max: ${RAIL_WIDTH.max}, normal: ${RAIL_WIDTH.normal}, fold: ${RAIL_WIDTH.fold} }`));
  assert.match(js, /ooa_rail_w/);
  const css = readFileSync(new URL('../frame.css', import.meta.url), 'utf8');
  assert.match(css, /\.of-rail \{ flex: 0 0 var\(--of-rail-w, 252px\); width: var\(--of-rail-w, 252px\);/);
});

test('the strip above the page is navy like the rail (look A), its text light', () => {
  const css = readFileSync(new URL('../frame.css', import.meta.url), 'utf8');
  assert.match(css, /\.of-strip \{[^}]*background: var\(--of-rail\)/);
  assert.match(css, /\.of-crumbs \[aria-current\] \{ color: #fff;/);
});

test('sign-in buttons: customer blue, employee navy, register white with a line, each with its own icon', () => {
  const b = signInButtons([{ kind: 'customer', href: '/c' }, { kind: 'employee', href: '/e' }, { kind: 'register', href: '/r' }]);
  assert.deepEqual([...b.matchAll(/class="of-btn (of-btn-\w+)" href="[^"]+" data-kind="(\w+)"/g)].map((m) => `${m[2]}:${m[1]}`),
    ['customer:of-btn-primary', 'employee:of-btn-navy', 'register:of-btn-line']);
});

test('language menu: English, ticked, with ?lang= links', () => {
  const h = renderFrame({ portal: 'Docs', user: { name: 'A' } });
  assert.match(h, /aria-checked="true" href="\?lang=en" lang="en" data-lang="en">English/);
});
