// Geographies: regions made of countries (each with a ticket-number prefix and where its data is kept), support centres
// with a time zone, working hours, holiday calendar and languages, and the regions each staff member covers.
import { html, field, select } from '@ooa-portals/portal-core/html.mjs';
import { render, need, str, int, checked } from '@ooa-portals/portal-core/app.mjs';
import { table as tbl } from '@ooa-portals/portal-core/db.mjs';
import { form, input, button, table, countryName, zoneSelect, textarea, checkbox, countries } from '@ooa-portals/portal-core/ui.mjs';
import { validTz, WORKWEEK, isOpen } from '@ooa-portals/portal-core/time.mjs';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const EU = ['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'GB', 'CH', 'NO', 'IS', 'LI'];

/** "09:00-13:00, 14:00-18:00" -> [['09:00','13:00'],['14:00','18:00']]; null when not valid. */
export function parseHours(text) {
  const t = String(text ?? '').trim();
  if (!t || /^(closed|-)$/i.test(t)) return [];
  if (/^(24h|all day)$/i.test(t)) return [['00:00', '24:00']];
  const out = [];
  for (const part of t.split(',')) {
    const m = part.trim().match(/^([01]\d|2[0-3]):([0-5]\d)\s*-\s*([01]\d|2[0-4]):([0-5]\d)$/);
    if (!m) return null;
    const s = `${m[1]}:${m[2]}`;
    const e = `${m[3]}:${m[4]}`;
    if (e <= s || (m[3] === '24' && m[4] !== '00')) return null;
    out.push([s, e]);
  }
  return out;
}
export const showHours = (list) => (!list?.length ? 'Closed' : list.map(([s, e]) => (s === '00:00' && e === '24:00' ? 'All day' : `${s}-${e}`)).join(', '));

const calCache = new Map();
/** The business-hours calendar of a support centre (cached for a minute); null = around the clock. */
export async function calendarFor(db, centreId) {
  if (!centreId) return null;
  const hit = calCache.get(centreId);
  if (hit && hit.at > Date.now() - 60000) return hit.cal;
  const c = await db.get('SELECT * FROM centres WHERE id = ?', [centreId]);
  let cal = null;
  if (c) {
    const days = c.calendar_id ? (await db.all('SELECT day FROM holidays WHERE calendar_id = ?', [c.calendar_id])).map((h) => h.day) : [];
    cal = { tz: c.time_zone, hours: JSON.parse(c.hours), holidays: new Set(days) };
  }
  calCache.set(centreId, { at: Date.now(), cal });
  return cal;
}
export const forgetCalendars = () => calCache.clear();

/** The region that serves a country (its mapping, otherwise the default region). */
export async function regionForCountry(S, country) {
  const r = country ? await S.db.get('SELECT r.* FROM region_countries rc JOIN regions r ON r.id = rc.region_id WHERE rc.country = ? AND r.active = 1', [country]) : null;
  if (r) return r;
  const code = await S.settings.get('geo.default_region');
  return (await S.db.get('SELECT * FROM regions WHERE code = ? AND active = 1', [code])) ?? (await S.db.get('SELECT * FROM regions WHERE active = 1 ORDER BY sort, id LIMIT 1'));
}
/** The main centre of a region (first by order), and the centres open at a moment. */
export async function mainCentre(db, regionId) {
  return db.get('SELECT * FROM centres WHERE region_id = ? AND active = 1 ORDER BY sort, id LIMIT 1', [regionId]);
}
export async function openCentres(db, at = new Date(), { regionId = null, followSunOnly = false } = {}) {
  const rows = await db.all(`SELECT * FROM centres WHERE active = 1${regionId ? ' AND region_id = ?' : ''}${followSunOnly ? ' AND follow_sun = 1' : ''} ORDER BY sort, id`, regionId ? [regionId] : []);
  const out = [];
  for (const c of rows) if (isOpen(at, await calendarFor(db, c.id))) out.push(c);
  return out;
}

export const geoModule = {
  id: 'geo',
  setupLinks: () => [{ group: 'Support', href: '/admin/geo', label: 'Regions, centres, hours, holidays', perm: 'geo.manage' }],
  name: 'Regions and support centres',
  migrations: [{
    id: '001',
    tables: [
      tbl('regions', { id: 'id', code: 'str:10!', name: 'str:120!', ticket_prefix: 'str:6!', data_location: 'str:200', active: 'bool!=1', sort: 'int!=0' }, { unique: [['code']] }),
      tbl('region_countries', { id: 'id', region_id: 'ref!', country: 'str:2!' }, { unique: [['country']], indexes: [['region_id']] }),
      tbl('holiday_calendars', { id: 'id', name: 'str:120!' }),
      tbl('holidays', { id: 'id', calendar_id: 'ref!', day: 'date!', name: 'str:120!' }, { unique: [['calendar_id', 'day']] }),
      tbl('centres', {
        id: 'id', name: 'str:120!', region_id: 'ref!', time_zone: 'str:60!', hours: 'json!', calendar_id: 'ref', languages: 'str:200', active: 'bool!=1', sort: 'int!=0', follow_sun: 'bool!',
      }, { indexes: [['region_id']] }),
      tbl('user_regions', { id: 'id', user_id: 'ref!', region_id: 'ref!' }, { unique: [['user_id', 'region_id']] }),
    ],
  }],
  permissions: [{ key: 'geo.manage', label: 'Change regions, centres, working hours and holidays', group: 'Setup' }],
  roles: [{ code: 'admin', grants: { 'geo.manage': 'all' } }],
  settings: [
    { key: 'geo.default_region', value: 'US', label: 'Region for countries no region lists (region code)', group: 'Regions' },
  ],
  async seed(S) {
    const db = S.db;
    if (await db.get('SELECT id FROM regions LIMIT 1')) return;
    const start = [
      { code: 'IN', name: 'India', prefix: 'IN', loc: 'India', countries: ['IN'], centre: 'India centre', tz: 'Asia/Kolkata', langs: 'English, Hindi' },
      { code: 'US', name: 'United States', prefix: 'US', loc: 'United States', countries: ['US', 'CA'], centre: 'US centre', tz: 'America/New_York', langs: 'English' },
      { code: 'EU', name: 'Europe', prefix: 'EU', loc: 'European Union', countries: EU, centre: 'Europe centre', tz: 'Europe/Berlin', langs: 'English, German' },
    ];
    let sort = 0;
    for (const s of start) {
      sort += 10;
      const rid = await db.insert('regions', { code: s.code, name: s.name, ticket_prefix: s.prefix, data_location: s.loc, active: 1, sort });
      for (const c of s.countries) await db.insert('region_countries', { region_id: rid, country: c });
      const cal = await db.insert('holiday_calendars', { name: `${s.centre} holidays` });
      await db.insert('centres', { name: s.centre, region_id: rid, time_zone: s.tz, hours: WORKWEEK, calendar_id: cal, languages: s.langs, active: 1, sort, follow_sun: 1 });
    }
  },
  menu: () => [],
  routes(r, S) {
    const db = S.db;
    const g = need('geo.manage');

    r.get('/admin/geo', g, async (req, res) => {
      const ctx = req.ctx;
      const regions = await db.all('SELECT * FROM regions ORDER BY sort, id');
      const counts = new Map((await db.all('SELECT region_id, COUNT(*) AS n FROM region_countries GROUP BY region_id')).map((x) => [x.region_id, Number(x.n)]));
      const centres = await db.all('SELECT c.*, r.name AS region FROM centres c JOIN regions r ON r.id = c.region_id ORDER BY c.sort, c.id');
      const cals = await db.all('SELECT hc.*, (SELECT COUNT(*) FROM holidays h WHERE h.calendar_id = hc.id) AS n FROM holiday_calendars hc ORDER BY name');
      const open = new Set((await openCentres(db)).map((c) => c.id));
      render(ctx, {
        title: 'Regions and centres', wide: true,
        body: html`<h1>Regions and support centres</h1>
<p class="muted">A region groups countries; tickets from those countries get the region's number prefix and are served by its centres. Centres have their own hours and holidays; targets count only open hours.</p>
<section class="card"><h2>Regions</h2>${table(regions, [
  { label: 'Code', cell: (x) => html`<a href="/admin/geo/regions/${x.id}">${x.code}</a>` }, { label: 'Name', cell: (x) => x.name },
  { label: 'Ticket prefix', cell: (x) => x.ticket_prefix }, { label: 'Countries', cell: (x) => counts.get(x.id) ?? 0, num: true },
  { label: 'Data kept in', cell: (x) => x.data_location }, { label: 'State', cell: (x) => (Number(x.active) ? 'In use' : 'Off') },
])}<p><a class="btn secondary" href="/admin/geo/regions/new">Add a region</a></p></section>
<section class="card"><h2>Support centres</h2>${table(centres, [
  { label: 'Centre', cell: (x) => html`<a href="/admin/geo/centres/${x.id}">${x.name}</a>` }, { label: 'Region', cell: (x) => x.region },
  { label: 'Time zone', cell: (x) => x.time_zone }, { label: 'Monday', cell: (x) => showHours(JSON.parse(x.hours)[1]) },
  { label: 'Languages', cell: (x) => x.languages }, { label: 'Hand over at closing', cell: (x) => (Number(x.follow_sun) ? 'Yes' : 'No') },
  { label: 'Now', cell: (x) => (open.has(x.id) ? html`<span class="ok">Open</span>` : html`<span class="muted">Closed</span>`) },
])}<p><a class="btn secondary" href="/admin/geo/centres/new">Add a centre</a></p></section>
<section class="card"><h2>Holiday calendars</h2>${table(cals, [
  { label: 'Calendar', cell: (x) => html`<a href="/admin/geo/calendars/${x.id}">${x.name}</a>` }, { label: 'Days', cell: (x) => x.n, num: true },
])}${form(ctx, '/admin/geo/calendars', html`<p class="row">${input('name', '', { required: true, placeholder: 'Name of a new calendar' })} ${button('Add', { kind: 'secondary' })}</p>`)}</section>`,
      });
    });

    // regions
    r.get('/admin/geo/regions/:id', g, async (req, res) => {
      const ctx = req.ctx;
      const isNew = req.params.id === 'new';
      const x = isNew ? { code: '', name: '', ticket_prefix: '', data_location: '', active: 1, sort: 100 } : await db.get('SELECT * FROM regions WHERE id = ?', [int(req.params.id)]);
      if (!x) return res.redirect(303, '/admin/geo');
      const cs = isNew ? [] : (await db.all('SELECT country FROM region_countries WHERE region_id = ? ORDER BY country', [x.id])).map((c) => c.country);
      render(ctx, {
        title: isNew ? 'New region' : x.name,
        body: html`<h1>${isNew ? 'New region' : x.name}</h1>${form(ctx, `/admin/geo/regions/${isNew ? 'new' : x.id}`, html`
<div class="cols">${field('Code', input('code', x.code, { required: true, max: 10 }), 'Short, for example IN or APAC.')}
${field('Name', input('name', x.name, { required: true }))}
${field('Ticket number prefix', input('ticket_prefix', x.ticket_prefix, { required: true, max: 6 }), 'Letters and digits; tickets are numbered like IN-000123.')}
${field('Data kept in', input('data_location', x.data_location), 'Shown to the organisations of this region.')}
${field('Order', input('sort', x.sort, { type: 'number' }))}</div>
${field('Countries (two-letter codes, separated by commas or spaces)', textarea('countries', cs.join(', '), { rows: 3 }), html`For example IN, LK, NP. A country belongs to one region. <span class="mono">${cs.map(countryName).join(', ')}</span>`)}
${checkbox('active', Number(x.active), 'In use')}
<p>${button('Save')}</p>`)}`,
      });
    });
    r.post('/admin/geo/regions/:id', g, async (req, res) => {
      const ctx = req.ctx;
      const isNew = req.params.id === 'new';
      const vals = {
        code: str(req.body.code, 10).toUpperCase(), name: str(req.body.name, 120), ticket_prefix: str(req.body.ticket_prefix, 6).toUpperCase(),
        data_location: str(req.body.data_location) || null, sort: int(req.body.sort) ?? 100, active: checked(req.body.active) ? 1 : 0,
      };
      if (!/^[A-Z0-9]{1,10}$/.test(vals.code) || !vals.name || !/^[A-Z0-9]{1,6}$/.test(vals.ticket_prefix)) return ctx.redirect(req.originalUrl, 'Code and prefix: letters and digits only; name is needed.', 'error');
      const known = new Set(countries().map((c) => c.value));
      const list = [...new Set(String(req.body.countries ?? '').toUpperCase().split(/[\s,;]+/).filter(Boolean))];
      const bad = list.filter((c) => !known.has(c));
      if (bad.length) return ctx.redirect(req.originalUrl, `Unknown country codes: ${bad.join(', ')}`, 'error');
      const clash = await db.get('SELECT id FROM regions WHERE code = ? AND id <> ?', [vals.code, isNew ? 0 : int(req.params.id)]);
      if (clash) return ctx.redirect(req.originalUrl, 'Another region has this code.', 'error');
      const id = await db.tx(async (t) => {
        const rid = isNew ? await t.insert('regions', vals) : (await t.update('regions', int(req.params.id), vals), int(req.params.id));
        await t.run('DELETE FROM region_countries WHERE region_id = ?', [rid]);
        if (list.length) await t.run(`DELETE FROM region_countries WHERE country IN (${list.map(() => '?').join(', ')})`, list);
        for (const c of list) await t.insert('region_countries', { region_id: rid, country: c });
        return rid;
      });
      await ctx.audit(isNew ? 'region.create' : 'region.update', 'region', id, { ...vals, countries: list });
      await ctx.redirect('/admin/geo', 'Region saved. Countries listed here left any other region.');
    });

    // centres
    r.get('/admin/geo/centres/:id', g, async (req, res) => {
      const ctx = req.ctx;
      const isNew = req.params.id === 'new';
      const x = isNew ? { name: '', region_id: null, time_zone: 'UTC', hours: JSON.stringify(WORKWEEK), calendar_id: null, languages: 'English', active: 1, sort: 100, follow_sun: 1 }
        : await db.get('SELECT * FROM centres WHERE id = ?', [int(req.params.id)]);
      if (!x) return res.redirect(303, '/admin/geo');
      const hours = JSON.parse(x.hours);
      const regions = await db.all('SELECT id, name FROM regions ORDER BY sort');
      const cals = await db.all('SELECT id, name FROM holiday_calendars ORDER BY name');
      render(ctx, {
        title: isNew ? 'New centre' : x.name,
        body: html`<h1>${isNew ? 'New support centre' : x.name}</h1>${form(ctx, `/admin/geo/centres/${isNew ? 'new' : x.id}`, html`
<div class="cols">${field('Name', input('name', x.name, { required: true }))}
${field('Region', select('region_id', regions.map((g2) => ({ value: g2.id, label: g2.name })), x.region_id, { required: true }))}
${field('Time zone', zoneSelect('time_zone', x.time_zone))}
${field('Holiday calendar', select('calendar_id', cals.map((c) => ({ value: c.id, label: c.name })), x.calendar_id, { empty: 'None' }))}
${field('Languages', input('languages', x.languages), 'For example English, German.')}
${field('Order', input('sort', x.sort, { type: 'number' }), 'The first centre of a region is its main centre.')}</div>
<h3>Working hours</h3><p class="muted">Per day: 09:00-18:00, or two parts 09:00-13:00, 14:00-18:00, or "all day", or "closed".</p>
<div class="cols">${DAYS.map((d, i) => field(d, input(`h${i}`, showHours(hours[i]) === 'Closed' ? 'closed' : showHours(hours[i]) === 'All day' ? 'all day' : showHours(hours[i]))))}</div>
${checkbox('follow_sun', Number(x.follow_sun), 'At closing, urgent open tickets move to a centre that is open (follow the sun)')}
${checkbox('active', Number(x.active), 'In use')}
<p>${button('Save')}</p>`)}`,
      });
    });
    r.post('/admin/geo/centres/:id', g, async (req, res) => {
      const ctx = req.ctx;
      const isNew = req.params.id === 'new';
      const hours = {};
      for (let i = 0; i < 7; i++) {
        const h = parseHours(req.body[`h${i}`]);
        if (h === null) return ctx.redirect(req.originalUrl, `${DAYS[i]}: write hours like 09:00-18:00.`, 'error');
        hours[i] = h;
      }
      const tz = str(req.body.time_zone, 60);
      const vals = {
        name: str(req.body.name, 120), region_id: int(req.body.region_id), time_zone: validTz(tz) ? tz : 'UTC', hours, calendar_id: int(req.body.calendar_id),
        languages: str(req.body.languages) || null, sort: int(req.body.sort) ?? 100, active: checked(req.body.active) ? 1 : 0, follow_sun: checked(req.body.follow_sun) ? 1 : 0,
      };
      if (!vals.name || !vals.region_id) return ctx.redirect(req.originalUrl, 'Name and region are needed.', 'error');
      const id = isNew ? await db.insert('centres', vals) : (await db.update('centres', int(req.params.id), vals), int(req.params.id));
      forgetCalendars();
      await ctx.audit(isNew ? 'centre.create' : 'centre.update', 'centre', id, vals);
      await ctx.redirect('/admin/geo', 'Centre saved.');
    });

    // holiday calendars
    r.post('/admin/geo/calendars', g, async (req, res) => {
      const name = str(req.body.name, 120);
      if (name) { const id = await db.insert('holiday_calendars', { name }); await req.ctx.audit('calendar.create', 'calendar', id, { name }); return req.ctx.redirect(`/admin/geo/calendars/${id}`); }
      await req.ctx.redirect('/admin/geo');
    });
    r.get('/admin/geo/calendars/:id', g, async (req, res) => {
      const ctx = req.ctx;
      const c = await db.get('SELECT * FROM holiday_calendars WHERE id = ?', [int(req.params.id)]);
      if (!c) return res.redirect(303, '/admin/geo');
      const days = await db.all('SELECT * FROM holidays WHERE calendar_id = ? ORDER BY day', [c.id]);
      render(ctx, {
        title: c.name,
        body: html`<h1>${c.name}</h1><p class="muted">On these days the centres using this calendar are closed; targets do not count them.</p>
${form(ctx, `/admin/geo/calendars/${c.id}`, html`
${field('Days, one per line: YYYY-MM-DD name', textarea('days', days.map((d) => `${d.day} ${d.name}`).join('\n'), { rows: 14 }), 'Paste a year at a time. Lines you remove are deleted.')}
<p>${button('Save')}</p>`)}`,
      });
    });
    r.post('/admin/geo/calendars/:id', g, async (req, res) => {
      const ctx = req.ctx;
      const id = int(req.params.id);
      const rows = [];
      for (const line of String(req.body.days ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
        const m = line.match(/^(\d{4}-\d{2}-\d{2})\s*(.*)$/);
        if (!m || Number.isNaN(Date.parse(`${m[1]}T00:00:00Z`))) return ctx.redirect(req.originalUrl, `Not a date: ${line.slice(0, 40)}`, 'error');
        rows.push({ day: m[1], name: (m[2] || 'Holiday').slice(0, 120) });
      }
      await db.tx(async (t) => {
        await t.run('DELETE FROM holidays WHERE calendar_id = ?', [id]);
        const seen = new Set();
        for (const x of rows) if (!seen.has(x.day)) { seen.add(x.day); await t.insert('holidays', { calendar_id: id, ...x }); }
      });
      forgetCalendars();
      await ctx.audit('calendar.update', 'calendar', id, { days: rows.length });
      await ctx.redirect('/admin/geo', 'Holidays saved.');
    });
  },
};
