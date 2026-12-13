import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { listState, applyList, hrefWith, renderListPage, renderDetail } from '../kit.mjs';
import { makeT, pickLang, LANGUAGES, formatNumber } from '../text.mjs';

const ROWS = Array.from({ length: 60 }, (_, i) => ({ code: `C${String(i + 1).padStart(2, '0')}`, area: i < 40 ? 'EXCEL' : 'PDF', text: i === 5 ? 'Bad filter' : 'x' }));
const FILTERS = [{ name: 'area', label: 'Area', options: [{ value: 'EXCEL', label: 'Excel' }, { value: 'PDF', label: 'PDF' }] }];

test('the state comes from the address; unknown values are ignored', () => {
  const s = listState('q=bad&area=PDF&page=2&per=50', { filters: FILTERS });
  assert.deepEqual([s.q, s.filters, s.page, s.perPage], ['bad', { area: 'PDF' }, 2, 50]);
  const z = listState('area=NOPE&per=7&page=-1', { filters: FILTERS });
  assert.deepEqual([z.filters, z.perPage, z.page], [{}, 25, 1]);
});

test('filter, search and page', () => {
  const r = applyList(ROWS, listState('area=EXCEL&page=2', { filters: FILTERS }), { filters: FILTERS, searchIn: ['code', 'text'] });
  assert.deepEqual([r.total, r.pages, r.page, r.from, r.to, r.rows[0].code], [40, 2, 2, 26, 40, 'C26']);
  const s = applyList(ROWS, listState('q=bad filter'), { searchIn: ['code', 'text'] });
  assert.deepEqual(s.rows.map((x) => x.code), ['C06']);
});

test('links keep the other values and go back to page 1', () => {
  assert.equal(hrefWith('/e', 'area=PDF&page=3', { q: 'x' }), '/e?area=PDF&q=x');
  assert.equal(hrefWith('/e', 'area=PDF', { area: null }), '/e');
  assert.equal(hrefWith('/e', 'area=PDF', { page: 2 }), '/e?area=PDF&page=2');
});

test('the list page: header, chips with Clear all, numbered rows that count on, pager; no inline styles', () => {
  const st = listState('area=EXCEL&page=2', { filters: FILTERS });
  const h = renderListPage({ base: '/e', query: 'area=EXCEL&page=2', title: 'Error codes', badges: ['60 codes'], filters: FILTERS, state: st,
    result: applyList(ROWS, st, { filters: FILTERS }), columns: [{ key: 'code', label: 'Code', cls: 'mono', width: 20 }],
    groups: [{ label: 'Office', open: true, items: [{ label: 'EXCEL', count: 40, href: '/e?area=EXCEL', current: true }] }] });
  assert.match(h, /<h1 class="ok-title">Error codes<\/h1>/);
  assert.match(h, /Area: Excel<a href="\/e"/);
  assert.match(h, /Clear all/);
  assert.match(h, /Showing 26–40 of 40/);
  assert.match(h, /<td class="ok-num">26<\/td>/);
  assert.match(h, /<th scope="col" class="ok-w-20">Code<\/th>/);
  assert.match(h, /<span class="ok-page" aria-current="page">2<\/span>/);
  assert.match(h, /aria-current="page"><span>EXCEL<\/span><span class="ok-n">40/);
  assert.doesNotMatch(h, /\sstyle=|<script|\son[a-z]+=/i);
  const none = renderListPage({ base: '/e', title: 'X', state: listState('q=zzz'), result: applyList(ROWS, listState('q=zzz'), { searchIn: ['code'] }), columns: [] });
  assert.match(none, /Nothing matches these filters/);
});

test('the detail page', () => {
  const h = renderDetail({ title: 'EXCEL.BAD_FILTER', fields: [['Area', 'EXCEL']], sections: [{ title: 'What to do', html: '<p>y</p>' }], prev: { href: '/a', label: 'A' } });
  assert.match(h, /<dt>Area<\/dt><dd>EXCEL<\/dd>/);
  assert.match(h, /Previous page/);
});

test('words: English, numbers the language way, ?lang= then the cookie then the browser', () => {
  const t = makeT('en', { 'x.count': '{n} codes' });
  assert.equal(t('x.count', { n: 1841 }), '1,841 codes');
  assert.equal(t('frame.signIn'), 'Sign in');
  assert.equal(t('missing.key'), 'missing.key');
  assert.equal(pickLang({ query: 'xx', cookie: 'ooa_lang=en', accept: 'fr-FR' }), 'en');
  assert.equal(formatNumber(1841), '1,841');
});

test('every language file has exactly the keys English has', () => {
  const dir = new URL('../text/', import.meta.url);
  const en = Object.keys(JSON.parse(readFileSync(new URL('en.json', dir), 'utf8'))).sort();
  for (const f of readdirSync(dir)) {
    const keys = Object.keys(JSON.parse(readFileSync(new URL(f, dir), 'utf8'))).sort();
    assert.deepEqual(keys, en, f);
  }
  assert.ok(LANGUAGES.every((l) => readdirSync(dir).includes(`${l.code}.json`)));
});

test('no English written into the frame or the kit: every word on screen comes from the text files', () => {
  for (const f of ['frame.mjs', 'kit.mjs']) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    // words between > and < in the HTML templates (not ${…}, entities or punctuation)
    const loose = [...src.matchAll(/>([A-Za-z][A-Za-z ,.'’-]{2,})</g)].map((m) => m[1]).filter((w) => w !== 'ONEOFFICEAUTOMATION');
    assert.deepEqual(loose, [], f);
  }
});

test('the kit\'s link colour leaves buttons alone, so a link styled as a button keeps its own text colour', () => {
  const css = readFileSync(new URL('../kit.css', import.meta.url), 'utf8');
  const rules = [...css.matchAll(/^([^{}]*\.ok-page-kit[^{}]*\ba\b[^{}]*)\{[^}]*\bcolor:/gm)].map((m) => m[1].trim());
  // any rule that colours every link in the kit must leave out .btn (a heavier rule would beat .btn's white text)
  for (const sel of rules.filter((s) => /\.ok-page-kit a\b(?![.\[:-])|\.ok-page-kit a:where/.test(s))) assert.match(sel, /:not\(\.btn\)/, sel);
  assert.ok(rules.some((s) => s.includes('a:where(:not(.btn))')));
});
