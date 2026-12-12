# packages/portal-frame: the page frame every portal shares

One frame for docs., downloads., support., store., partners. and licenses. (look A, chosen 12 Dec 2026):

- a navy side rail; at its **top left the person** (initials, name, "company · role"; a menu with My account and Sign out),
  or a Sign in button when nobody is signed in;
- the **portal's name**, then **one tree**: Home, the portal's own sections in groups (two levels), Admin last
  (staff only, because each portal shows only the entries the person may open);
- at the bottom: Help for this portal (when it has a help page), Sign out, the logo, Privacy and Terms;
- a strip above the content: where you are (portal / group / page) and, where the portal has one, its search.

**No links to another portal**, anywhere in the frame (a test checks it). Privacy and Terms link to the main site.
On phones and narrow windows (900 px and less) the rail becomes a bar at the top and the tree opens with the menu button.

Every portal repository carries the **same copy** of this folder. Change it in one repository, then copy it to the
other five (support, store, partners, licenses: `packages/portal-frame`; docs and downloads: `packages/portal-frame` too).

| File | What it is |
|---|---|
| `frame.mjs` | `renderFrame(f)`: the page body (rail + strip + your content) as one HTML string; `treeFromMenu(menu)`, `currentHref`, `crumbsFor`, `initials`. No dependencies, no inline styles or scripts (the portals allow `'self'` only). |
| `frame.css` | The frame's look, with its own colours. Contrast is in the file's first lines. |
| `frame.js` | Phones: the menu button. The account menu closes on Escape or a click elsewhere. Static sites: fills in the person from the sign-in service (`data-me`, for example `/_sso/me` answering `{ name, detail }`). |
| `test/frame.test.mjs` | `npm test` |

## Plugging it in

- **Node portals** (support, store, partners, licenses): `packages/portal-core/src/frame.mjs` does it. Each module's
  menu entry carries `group` (the tree's group; `Admin` goes last). The switch `PORTAL_FRAME=off` in the portal's settings
  file brings back the old header and footer (without the links to other portals).
- **Static sites** (docs, downloads): the page is built with the frame around it; the person comes from `/_sso/me` of
  the site's sign-in service, read by `frame.js`.
