// The text catalogue: words on screen and in mail by locale, with English as the fallback.
// Modules add texts with defineTexts('en', {...}); a person's locale comes from their profile.
const TEXTS = new Map();

export function defineTexts(locale, entries) {
  const m = TEXTS.get(locale) ?? TEXTS.set(locale, new Map()).get(locale);
  for (const [k, v] of Object.entries(entries)) m.set(k, v);
}
export const locales = () => [...TEXTS.keys()];

/** t('ticket.created', { number }) in a locale; {name} placeholders are filled; unknown keys show the key. */
export function translator(locale = 'en') {
  return (key, vars = {}) => {
    const s = TEXTS.get(locale)?.get(key) ?? TEXTS.get('en')?.get(key) ?? key;
    return s.replace(/\{(\w+)\}/g, (_, k) => (vars[k] ?? `{${k}}`));
  };
}

defineTexts('en', {
  'nav.signin': 'Sign in', 'nav.signout': 'Sign out', 'nav.docs': 'Docs', 'nav.downloads': 'Downloads',
  'error.notfound': 'Page not found', 'error.forbidden': 'You may not open this page', 'error.server': 'Something went wrong',
  'error.csrf': 'The form was too old. Open the page again and repeat.',
});
