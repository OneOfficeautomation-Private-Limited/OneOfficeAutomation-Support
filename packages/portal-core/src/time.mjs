// Time zones and business hours with the built-in Intl API (no libraries).
// A calendar is { tz: 'Asia/Kolkata', hours: { 0: [], 1: [['09:00','18:00']], ... 6: [] }, holidays: Set<'YYYY-MM-DD'> }
// (0 = Sunday). A null calendar means around the clock.

const fmtCache = new Map();
function partsFmt(tz) {
  if (!fmtCache.has(tz)) fmtCache.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  return fmtCache.get(tz);
}
/** True when tz is a time zone the runtime knows (IANA name such as Europe/Berlin). An empty or missing value is not:
 * Intl would quietly use the server's own zone for it. */
export function validTz(tz) { if (typeof tz !== 'string' || !tz.trim()) return false; try { partsFmt(tz); return true; } catch { return false; } }

function localParts(tz, ms) {
  const p = Object.fromEntries(partsFmt(tz).formatToParts(new Date(ms)).filter((x) => x.type !== 'literal').map((x) => [x.type, Number(x.value)]));
  return p;
}
/** Minutes the zone is ahead of UTC at this instant. */
function offsetMs(tz, ms) {
  const p = localParts(tz, ms);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}
/** The instant of a local wall-clock time ('YYYY-MM-DD', 'HH:MM') in a zone. */
export function zonedToUtc(day, hhmm, tz) {
  const [y, m, d] = day.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const o1 = offsetMs(tz, guess);
  let t = guess - o1;
  const o2 = offsetMs(tz, t);
  if (o2 !== o1) t = guess - o2;
  return t;
}
/** 'YYYY-MM-DD' of an instant in a zone. */
export function localDay(ms, tz) {
  const p = localParts(tz, ms);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}
const weekday = (day) => new Date(`${day}T00:00:00Z`).getUTCDay();
const nextDay = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);

function intervals(cal, day) {
  if (cal.holidays?.has(day)) return [];
  return (cal.hours?.[weekday(day)] ?? []).map(([s, e]) => [zonedToUtc(day, s, cal.tz), e === '24:00' ? zonedToUtc(nextDay(day), '00:00', cal.tz) : zonedToUtc(day, e, cal.tz)]).filter(([s, e]) => e > s);
}

/** The instant `minutes` business minutes after `start` (a Date); around the clock without a calendar. */
export function addBusinessMinutes(start, minutes, cal) {
  const t0 = start.getTime();
  if (!cal) return new Date(t0 + minutes * 60000);
  if (minutes <= 0) return new Date(t0);
  let remaining = minutes;
  let day = localDay(t0, cal.tz);
  // one day before, in case the start sits in an interval that began on the previous local day (24:00 ends)
  day = new Date(Date.parse(`${day}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  for (let i = 0; i < 800; i++) {
    for (const [s, e] of intervals(cal, day)) {
      const from = Math.max(s, t0);
      if (from >= e) continue;
      const avail = (e - from) / 60000;
      if (avail >= remaining) return new Date(from + remaining * 60000);
      remaining -= avail;
    }
    day = nextDay(day);
  }
  throw new Error('The business-hours calendar has no working time in the next two years');
}

/** Business minutes between two instants (0 when b is not after a). */
export function businessMinutesBetween(a, b, cal) {
  const ta = a.getTime();
  const tb = b.getTime();
  if (tb <= ta) return 0;
  if (!cal) return (tb - ta) / 60000;
  let total = 0;
  let day = new Date(Date.parse(`${localDay(ta, cal.tz)}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const last = localDay(tb, cal.tz);
  for (let i = 0; i < 1000; i++) {
    for (const [s, e] of intervals(cal, day)) {
      const from = Math.max(s, ta);
      const to = Math.min(e, tb);
      if (to > from) total += (to - from) / 60000;
    }
    if (day === last) break;
    day = nextDay(day);
  }
  return total;
}

/** Is the instant inside the calendar's working hours? */
export function isOpen(at, cal) {
  if (!cal) return true;
  const t = at.getTime();
  const day = localDay(t, cal.tz);
  return intervals(cal, day).some(([s, e]) => t >= s && t < e);
}

/** A time for people: in their own zone, 'YYYY-MM-DD HH:MM' plus the zone. */
export function showTime(d, tz = 'UTC') {
  if (!d) return '';
  const t = d instanceof Date ? d : new Date(`${String(d).replace(' ', 'T')}Z`);
  if (Number.isNaN(t.getTime())) return ''; // a stored value that is not a time shows as blank, not a broken page
  const p = localParts(validTz(tz) ? tz : 'UTC', t.getTime());
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

/** Minutes as people read them: 90 → "1 h 30 min", 2880 → "2 d". */
export function showMinutes(min) {
  const m = Math.round(Math.abs(min));
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  const mm = m % 60;
  const s = [d && `${d} d`, h && `${h} h`, mm && `${mm} min`].filter(Boolean).join(' ') || '0 min';
  return min < 0 ? `-${s}` : s;
}

/** Default working week: Monday to Friday 09:00-18:00. */
export const WORKWEEK = { 0: [], 1: [['09:00', '18:00']], 2: [['09:00', '18:00']], 3: [['09:00', '18:00']], 4: [['09:00', '18:00']], 5: [['09:00', '18:00']], 6: [] };
