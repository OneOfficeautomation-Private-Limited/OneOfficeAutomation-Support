# packages/brand: the portals' shared look ("look A, brand site")

Every portal (docs, support, downloads, store) carries the same copy of this folder. Change it in one repository,
then copy it to the other three, so the four sites stay one website.

| File | What it is |
|---|---|
| `brand.css` | Colours, fonts, header, hero band, cards, tables, buttons, footer. Light theme only, like oneofficeautomation.com. |
| `brand/logo.svg` | The company logo, the same file as the main site's `public/brand/ooa-logo.svg`. |
| `brand/favicon.svg`, `brand/apple-touch-icon.png` | Browser icons, the main site's. |
| `brand/fonts/*.woff2` | Inter (text) and Poppins (headings), SIL Open Font License (`OFL-*.txt`). |

A portal serves `brand.css` and the `brand/` folder **side by side** (for example `/static/brand.css` and
`/static/brand/...`), because `brand.css` loads its fonts from `brand/fonts/` relative to itself. Nothing comes from another
site, so the strict Content-Security-Policy (`'self'` only) holds.

## The page frame (same on every portal)

```html
<a class="skip" href="#main">Skip to content</a>
<header class="site-header"><div class="wrap">
  <a class="logo" href="/"><img src="…/brand/logo.svg" alt="ONEOFFICEAUTOMATION" width="64" height="40"><span class="portal">Store</span></a>
  <nav class="site-nav" aria-label="Main"> … <a href="…" aria-current="page">…</a> … </nav>
  <div class="site-actions"><a href="https://oneofficeautomation.com/">oneofficeautomation.com</a> <a class="btn" href="/signin">Sign in</a></div>
</div></header>
<section class="hero"><div class="wrap"><div class="hero-text"> eyebrow, h1, .lead, .search </div><div class="hero-media"> figure.shot </div></div></section>
<main id="main" class="wrap page"> … </main>
<footer class="site-footer"> … </footer>
```

Inner pages use `<section class="hero slim">` with breadcrumbs (`.crumbs`) and the page title.

### Footer (the same four columns everywhere)

- Logo (`.logo-pill`) and one line: "Automation for every office."
- **Product**: Downloads (https://downloads.oneofficeautomation.com/), Docs (https://docs.oneofficeautomation.com/),
  Store (https://store.oneofficeautomation.com/)
- **Help**: Support (https://support.oneofficeautomation.com/), Contact (https://oneofficeautomation.com/contact),
  FAQs (https://oneofficeautomation.com/resources/faqs)
- **Company**: About (https://oneofficeautomation.com/about), Partners (https://oneofficeautomation.com/partners),
  Trust (https://oneofficeautomation.com/trust)
- Legal row: © ONEOFFICEAUTOMATION, Privacy (https://oneofficeautomation.com/privacy), Terms (https://oneofficeautomation.com/terms)

## Parts

`.btn` (`.secondary`, `.on-navy`, `.danger`, `.big`, `.small`), `.search`, `.field`, `.card` (`.soft`), `.tile`,
`.icon` (inline 24 px stroke SVG inside), `.item-card` (`.thumb`, `.body`, `.meta`), `.badge` (`.ok`, `.warn`, `.bad`,
`.outline`, `.navy`), `.notice` (`.ok`, `.warn`, `.bad`), `.scroll` + `table`, `figure.shot` (`.bar` + `img` + `figcaption`),
`ol.steps`, `ul.timeline`, `.empty`, `.side-nav`, `.crumbs`, layout `.cols`, `.cols-2/3/4`, `.split` (`.main` + `.side`).

## Rules

- Text never lighter than `--muted` (#4A5175). Grey is for borders, never behind grey text. Every pair is at least 4.5:1;
  the numbers are at the top of `brand.css`.
- One control height (38 px), one 6 px radius, one border colour (#7d8797). One filled blue button per area; the others
  are `.secondary`.
- Icons are our own simple stroke drawings (24 px grid), never emoji, never another company's artwork.
- Pictures of the product come from the Platform's screenshot capture (real screens, sample data only).
- Works from 320 px wide up: grids fold to one column, tables scroll in their box, the header wraps.

> Since 12 Dec 2026 the Node portals draw their pages in the shared frame (`packages/portal-frame`: side rail, the person at
> the top left, one tree). The header and footer above are what `PORTAL_FRAME=off` brings back.
