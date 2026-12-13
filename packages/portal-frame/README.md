# packages/portal-frame: the page frame every portal shares

One frame for docs., downloads., support., store., partners. and licenses. (look A, chosen 12 Dec 2026):

- a navy side rail; at its **top left the person** (initials, name, "company · role"; a menu with My account and Sign out),
  or a Sign in button when nobody is signed in;
- the **portal's name**, then **one tree**: Home, the portal's own sections in groups (two levels), Admin last
  (staff only, because each portal shows only the entries the person may open);
- at the bottom: Help for this portal (when it has a help page), Sign out, the logo, Privacy and Terms;
- a strip above the content: where you are (portal / group / page) and, where the portal has one, its search.
  Since 13 Dec 2026 the strip is navy like the rail, so a page's navy title band right under it reads as one block.

**Links to another portal only in "More sites"** (the grid button beside the portal's name: all six portals, the
current one ticked, then oneofficeautomation.com; the others open in a new tab). Page text never links across portals.

Since 12 Dec 2026 (enterprise batch) the rail also has:
- **Fold** (icons only, 60 px): one round button half way down the rail's edge (since 13 Dec 2026; the "Fold menu"
  entry at the bottom is gone). **Full screen** (in the strip; no rail, a "Show menu" button, Escape leaves it).
  The choice is kept in the `ooa_rail` cookie on `.oneofficeautomation.com`, so every subdomain opens the same way.
- **Menu width** (since 13 Dec 2026): drag the line between the rail and the page, 180 to 400 px (`RAIL_WIDTH` in
  frame.mjs; frame.js has the same numbers). Drag it far left (under 120 px) to fold, and out again to open;
  double-click for the normal 252 px; with the keyboard, the arrow keys move it 16 px, Enter folds or opens. The width
  is the CSS property `--of-rail-w`, kept in the `ooa_rail_w` cookie for every subdomain; frame.js sets it in
  `<head>`, before the page is drawn. `railWidthFromCookie(cookie)` reads it on a server.
- **Language** (English only today). Words come from `text/<lang>.json` through `makeT` (text.mjs); add a language by
  adding its file and its line in `LANGUAGES`. A test fails when a language file misses a key, or when frame.mjs or
  kit.mjs holds English of its own.
- **Signed out**: Register / Customer or partner sign in / Employee sign in (`signIn: [{ kind, href }]`, the portal's
  settings choose which).
- **Icons** for each tree entry (a menu entry's `icon`, a name from `ICON` in frame.mjs), so the folded rail still says
  something.

`kit.mjs` + `kit.css` are the **page kit** (look A): `listState` (from the address), `applyList`, `renderListPage`
(header with counts, search, drop-down filters, chips with Clear all, "Showing x–y of N", grouped list on the left,
numbered table, 25/50/100 rows, page numbers) and `renderDetail`. `roles.mjs` is the shared role list (Viewer, Member,
Customer admin, Partner admin, Staff, Portal admin). `sites.mjs` is the list for More sites.
On phones and narrow windows (900 px and less) the rail becomes a bar at the top and the tree opens with the menu button.

Every portal repository carries the **same copy** of this folder. Change it in one repository, then copy it to the
other five (support, store, partners, licenses: `packages/portal-frame`; docs and downloads: `packages/portal-frame` too).

| File | What it is |
|---|---|
| `frame.mjs` | `renderFrame(f)`: the page body (rail + strip + your content) as one HTML string; `treeFromMenu(menu)`, `currentHref`, `crumbsFor`, `initials`. No dependencies, no inline styles or scripts (the portals allow `'self'` only). |
| `frame.css` | The frame's look, with its own colours. Contrast is in the file's first lines. |
| `frame.js` | Phones: the menu button. The account menu closes on Escape or a click elsewhere. Static sites: fills in the person from the sign-in service (`data-me`, for example `/_sso/me` answering `{ name, detail }`). |
| `kit.mjs`, `kit.css` | The page kit for lists and detail pages. |
| `text.mjs`, `text/en.json` | Words on screen by language; `makeT`, `pickLang` (?lang=, cookie `ooa_lang`, browser), date and number formats. |
| `roles.mjs`, `sites.mjs` | The shared role list; the sites in More sites. |
| `test/*.test.mjs` | `npm test` |

## Plugging it in

- **Node portals** (support, store, partners, licenses): `packages/portal-core/src/frame.mjs` does it. Each module's
  menu entry carries `group` (the tree's group; `Admin` goes last). The switch `PORTAL_FRAME=off` in the portal's settings
  file brings back the old header and footer (without the links to other portals).
- **Static sites** (docs, downloads): the page is built with the frame around it; the person comes from `/_sso/me` of
  the site's sign-in service, read by `frame.js`.
