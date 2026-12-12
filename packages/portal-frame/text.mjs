// Words on screen, one place per language (list item K, 12 Dec 2026). The frame and the page kit never hold English
// themselves: they ask t('key'). English is the only language today; another is added by adding its file under
// text/ (same keys as text/en.json) and its line in LANGUAGES. A key missing in a language falls back to English, and
// a key missing everywhere shows the key itself, so a gap is visible, never a broken page.
import { readFileSync } from 'node:fs';

const load = (code) => JSON.parse(readFileSync(new URL(`./text/${code}.json`, import.meta.url), 'utf8'));

/** The languages a person can pick, each in its own name. `dir` is 'rtl' for right-to-left languages. */
export const LANGUAGES = [
  { code: 'en', label: 'English', dir: 'ltr' },
];
export const DEFAULT_LANG = 'en';

const FRAME = Object.fromEntries(LANGUAGES.map((l) => [l.code, load(l.code)]));

/** The frame's own words (text/<lang>.json) for one language, English underneath. */
export function frameText(lang = DEFAULT_LANG) {
  return { ...FRAME[DEFAULT_LANG], ...(FRAME[lang] ?? {}) };
}

/**
 * t(key, vars) for one language. `dicts` are the portal's own words for that language and for English, later ones
 * winning: makeT('en', portalEn) or makeT('hi', portalEn, portalHi). The frame's words sit underneath them.
 * "{count} codes" with { count: 3 } -> "3 codes"; numbers are written the language's way.
 */
export function makeT(lang = DEFAULT_LANG, ...dicts) {
  const words = Object.assign({}, frameText(lang), ...dicts);
  const num = new Intl.NumberFormat(localeOf(lang));
  const t = (key, vars) => {
    const s = words[key] ?? key;
    if (!vars) return s;
    return s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? (typeof vars[k] === 'number' ? num.format(vars[k]) : String(vars[k])) : m));
  };
  t.lang = lang;
  t.dir = LANGUAGES.find((l) => l.code === lang)?.dir ?? 'ltr';
  t.has = (key) => key in words;
  return t;
}

/** The language for a request: ?lang=, then the ooa_lang cookie (shared by every subdomain), then the browser's list. */
export function pickLang({ query, cookie, accept } = {}) {
  const ok = (c) => (c && LANGUAGES.some((l) => l.code === c) ? c : null);
  const fromCookie = /(?:^|;\s*)ooa_lang=([a-zA-Z-]+)/.exec(cookie ?? '')?.[1];
  const fromAccept = String(accept ?? '').split(',').map((p) => p.trim().split(';')[0].toLowerCase().split('-')[0]).find(ok);
  return ok(query) ?? ok(fromCookie) ?? fromAccept ?? DEFAULT_LANG;
}

/** The locale used for dates and numbers: the language, and the country when the browser gives one. */
export function localeOf(lang = DEFAULT_LANG, country) {
  return country ? `${lang}-${country}` : lang;
}

/** "12 Dec 2026" in the person's language (no time of day, no fixed country). */
export function formatDate(value, lang = DEFAULT_LANG, opts = { day: 'numeric', month: 'short', year: 'numeric' }) {
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? '' : new Intl.DateTimeFormat(localeOf(lang), opts).format(d);
}

/** 1841 -> "1,841" (or the language's way). */
export function formatNumber(n, lang = DEFAULT_LANG) {
  return new Intl.NumberFormat(localeOf(lang)).format(n);
}
