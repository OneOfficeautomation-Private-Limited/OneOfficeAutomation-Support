// The small core pieces the other files pass by: page building blocks (html, ui), the event bus and counters (kernel),
// the error pages and the background-job runner (app). Plus bad stored times and missing time zones.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { html, raw, textBlock, select } from '../src/html.mjs';
import { crumbs, searchBox, heroFull, heroSlim, shot, when } from '../src/ui.mjs';
import { eventBus, nextCounter } from '../src/kernel.mjs';
import { showTime, validTz } from '../src/time.mjs';
import { coreApp, startPortal, uniq } from './helpers.mjs';

// ---------- page building blocks ----------

test('textBlock keeps line breaks, links https addresses only, and escapes the rest', () => {
  const out = String(textBlock('Hi <b>you</b>\nsee https://example.com/a?b=1 or http://plain.test'));
  assert.match(out, /Hi &lt;b&gt;you&lt;\/b&gt;<br>/);
  assert.match(out, /<a href="https:\/\/example\.com\/a\?b=1" rel="noopener noreferrer nofollow">/);
  assert.doesNotMatch(out, /<a href="http:\/\/plain/);
});

test('select marks the current value, offers an empty choice when asked, and can be required', () => {
  const s = String(select('c', [{ value: 1, label: 'One' }, { value: 2, label: '<Two>' }], '2', { required: true, empty: 'Choose', id: 'cid' }));
  assert.match(s, /<select name="c" id="cid" required>/);
  assert.match(s, /<option value="">Choose<\/option>/);
  assert.match(s, /<option value="2" selected>&lt;Two&gt;<\/option>/);
  assert.doesNotMatch(String(select('c', [{ value: 1, label: 'One' }], null)), /selected|required|value=""/);
});

test('breadcrumbs, search box and heroes show only the parts they are given', () => {
  const c = String(crumbs([['/a', 'A'], 'Here']));
  assert.match(c, /<a href="\/a">A<\/a><span aria-hidden="true">›<\/span><span aria-current="page">Here<\/span>/);
  const s = String(searchBox({ action: '/find', value: '"x"', hidden: [['type', 'kb']] }));
  assert.match(s, /<input type="hidden" name="type" value="kb">/);
  assert.match(s, /value="&quot;x&quot;"/);
  const full = String(heroFull({ eyebrow: 'E', title: 'T', lead: 'L', search: { action: '/s' }, points: ['p1'], media: raw('<img>') }));
  for (const part of [/class="eyebrow">E/, /class="lead">L/, /role="search"/, /<li>p1<\/li>/, /hero-media"><img>/]) assert.match(full, part);
  const bare = String(heroFull({ title: 'T' }));
  assert.doesNotMatch(bare, /eyebrow|lead|search|hero-points|hero-media/);
  const slim = String(heroSlim({ crumbs: ['Here'], title: 'T', lead: 'L', meta: 'M', actions: 'A' }));
  for (const part of [/crumbs/, /class="lead">L/, /hero-meta">M/, /hero-actions">A/]) assert.match(slim, part);
  assert.doesNotMatch(String(heroSlim({ title: 'T' })), /crumbs|lead|hero-meta|hero-actions/);
});

test('a screenshot is shown only when the file was found at start-up, with its caption', () => {
  assert.equal(shot({ S: { shots: new Set() } }, 'a.png', 'A'), '');
  assert.equal(shot({}, 'a.png', 'A'), '');
  const s = String(shot({ S: { shots: new Set(['a.png']) } }, 'a.png', 'Alt', 'Cap'));
  assert.match(s, /src="\/static\/brand\/shots\/a\.png" alt="Alt"/);
  assert.match(s, /<figcaption>Cap<\/figcaption>/);
  assert.doesNotMatch(String(shot({ S: { shots: new Set(['a.png']) } }, 'a.png', 'Alt')), /figcaption/);
});

test('a stored time is shown in the reader\'s zone with the UTC time as its title', () => {
  const t = String(when({ tz: 'Asia/Kolkata' }, '2026-12-15 10:00:00'));
  assert.match(t, /datetime="2026-12-15T10:00:00Z"/);
  assert.match(t, /title="2026-12-15 10:00 UTC">2026-12-15 15:30<\/time>/);
  assert.equal(when({ tz: 'UTC' }, null), '');
});

test('a bad stored time shows as blank and does not break the page', () => {
  for (const bad of ['garbage', '2026-13-01 00:00:00', new Date('x')]) assert.equal(showTime(bad, 'UTC'), '', String(bad));
  assert.equal(when({ tz: 'UTC' }, 'garbage'), '');
  assert.equal(showTime('2026-12-15 10:00:00', 'Asia/Kolkata'), '2026-12-15 15:30', 'good times still show');
});

test('a missing or empty time zone is not counted as valid; a person without one sees UTC', () => {
  for (const tz of [undefined, null, '', '  ', 'Not/AZone']) assert.equal(validTz(tz), false, String(tz));
  assert.equal(validTz('Asia/Kolkata'), true);
  assert.equal(showTime('2026-12-15 10:00:00', undefined), '2026-12-15 10:00');
});

// ---------- events and counters ----------

test('events reach their own and the catch-all listeners; a failing listener is logged, the others still run', async () => {
  const errors = [];
  const bus = eventBus({ error: (m) => errors.push(m) });
  const seen = [];
  bus.on('ticket.made', (p) => seen.push(`a:${p.n}`));
  bus.on('ticket.made', () => { throw new Error('listener broke'); });
  bus.on('*', (p, name) => seen.push(`all:${name}`));
  await bus.emit('ticket.made', { n: 1 });
  await bus.emit('nobody.listens', {});
  assert.deepEqual(seen, ['a:1', 'all:ticket.made', 'all:nobody.listens']);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /event ticket\.made: .*listener broke/s);
});

test('counters start at 1 and go up by one, each name on its own', async () => {
  const { db } = await coreApp();
  try {
    const a = uniq('c'); const b = uniq('c');
    assert.deepEqual([await nextCounter(db, a), await nextCounter(db, a), await nextCounter(db, b), await nextCounter(db, a)], [1, 2, 1, 3]);
  } finally { await db.close(); }
});

// ---------- error pages and background jobs ----------

const logged = [];
const log = { info() {}, warn() {}, error: (m) => logged.push(m) };
const runs = [];
const broken = {
  id: 'broken', name: 'Broken part', optional: true,
  routes(r) {
    r.get('/boom', () => { throw new Error('page broke'); });
    r.get('/api/boom', () => { throw new Error('api broke'); });
    r.get('/half', (req, res) => { res.write('partial'); throw new Error('after the start'); });
  },
  jobs: [{ name: 'count', every: 3600000, run: async () => { runs.push('count'); } }, { name: 'fail', every: 3600000, run: async () => { throw new Error('job broke'); } }],
};
let P;
after(async () => { await P?.close(); });

test('errors: a page error gives a 500 page with the time, an API error JSON; both are logged', async () => {
  P = await startPortal({ modules: [broken] });
  P.S.log = log;
  const b = P.browser();
  const page = await b.go('/boom');
  assert.equal(page.status, 500);
  assert.match(page.text, /The error was logged/);
  const api = await fetch(`${P.base}/api/boom`);
  assert.equal(api.status, 500);
  assert.deepEqual(await api.json(), { error: 'server_error' });
  assert.deepEqual(await (await fetch(`${P.base}/api/none`)).json(), { error: 'not_found' });
  assert.equal((await b.go('/none')).status, 404);
  await assert.rejects(fetch(`${P.base}/half`).then((r) => r.text()), 'a broken answer that had started is cut off');
});

test('errors: a body over the limit is refused with 413', async () => {
  const r = await fetch(`${P.base}/x`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `a=${'x'.repeat(3 * 1024 * 1024)}` });
  assert.equal(r.status, 413);
});

test('jobs: run once runs each job; a failing job is logged and does not stop the others; a part switched off runs none', async () => {
  const { S, startJobs, stopJobs } = await coreApp({ modules: [broken], log });
  try {
    logged.length = 0; runs.length = 0;
    await S.runJobsOnce();
    assert.deepEqual(runs, ['count']);
    assert.ok(logged.some((m) => /job broken\.fail: .*job broke/s.test(m)));
    S.enabled.delete('broken');
    await S.runJobsOnce();
    assert.deepEqual(runs, ['count'], 'switched off: not run');
    startJobs(); stopJobs(); // timers are made and cleared without running
  } finally { await S.db.close(); }
});

test('html values: arrays join, null and false are empty, raw stays raw', () => {
  assert.equal(String(html`${['<a>', raw('<b>')]}|${null}|${false}|${0}`), '&lt;a&gt;<b>|||0');
});
