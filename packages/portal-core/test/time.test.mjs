// Time zones and business hours (src/time.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validTz, zonedToUtc, localDay, addBusinessMinutes, businessMinutesBetween, isOpen, showTime, showMinutes, WORKWEEK } from '../src/time.mjs';

const iso = (ms) => new Date(ms).toISOString();
const IST = { tz: 'Asia/Kolkata', hours: WORKWEEK, holidays: new Set() };

test('validTz knows IANA zones and refuses made-up ones', () => {
  assert.equal(validTz('Europe/Berlin'), true);
  assert.equal(validTz('UTC'), true);
  assert.equal(validTz('Mars/Olympus'), false);
});

test('zonedToUtc turns a wall-clock time into the instant, across zones and summer time', () => {
  assert.equal(iso(zonedToUtc('2026-01-15', '09:00', 'Asia/Kolkata')), '2026-01-15T03:30:00.000Z');
  assert.equal(iso(zonedToUtc('2026-01-15', '09:00', 'Europe/Berlin')), '2026-01-15T08:00:00.000Z'); // winter, +1
  assert.equal(iso(zonedToUtc('2026-07-15', '09:00', 'Europe/Berlin')), '2026-07-15T07:00:00.000Z'); // summer, +2
  assert.equal(iso(zonedToUtc('2026-07-15', '09:00', 'America/New_York')), '2026-07-15T13:00:00.000Z');
  assert.equal(iso(zonedToUtc('2026-03-29', '12:00', 'Europe/Berlin')), '2026-03-29T10:00:00.000Z'); // day the clocks change
});

test('localDay is the calendar day in the zone', () => {
  const t = Date.parse('2026-01-15T20:00:00Z');
  assert.equal(localDay(t, 'UTC'), '2026-01-15');
  assert.equal(localDay(t, 'Asia/Kolkata'), '2026-01-16'); // 01:30 the next day
  assert.equal(localDay(t, 'America/Los_Angeles'), '2026-01-15');
});

test('addBusinessMinutes without a calendar counts around the clock', () => {
  const s = new Date('2026-01-15T10:00:00Z');
  assert.equal(addBusinessMinutes(s, 90, null).toISOString(), '2026-01-15T11:30:00.000Z');
});

test('addBusinessMinutes with zero or negative minutes returns the start', () => {
  const s = new Date('2026-01-17T10:00:00Z'); // a Saturday
  assert.equal(addBusinessMinutes(s, 0, IST).getTime(), s.getTime());
  assert.equal(addBusinessMinutes(s, -5, IST).getTime(), s.getTime());
});

test('addBusinessMinutes stays inside working hours and skips nights and weekends', () => {
  // Thursday 2026-01-15 17:00 IST = 11:30Z; one hour left that day, then Friday 09:00 IST
  const thuLate = new Date('2026-01-15T11:30:00Z');
  assert.equal(addBusinessMinutes(thuLate, 30, IST).toISOString(), '2026-01-15T12:00:00.000Z');
  assert.equal(addBusinessMinutes(thuLate, 120, IST).toISOString(), '2026-01-16T04:30:00.000Z'); // Fri 10:00 IST
  // Friday 17:30 IST + 60 min: 30 on Friday, 30 on Monday
  const friLate = new Date('2026-01-16T12:00:00Z');
  assert.equal(addBusinessMinutes(friLate, 60, IST).toISOString(), '2026-01-19T04:00:00.000Z'); // Mon 09:30 IST
  // Saturday: starts on Monday 09:00
  assert.equal(addBusinessMinutes(new Date('2026-01-17T06:00:00Z'), 15, IST).toISOString(), '2026-01-19T03:45:00.000Z');
});

test('addBusinessMinutes skips holidays', () => {
  const cal = { ...IST, holidays: new Set(['2026-01-16']) };
  const thuLate = new Date('2026-01-15T11:30:00Z');
  assert.equal(addBusinessMinutes(thuLate, 120, cal).toISOString(), '2026-01-19T04:30:00.000Z'); // Mon 10:00 IST
});

test('addBusinessMinutes understands an interval that ends at 24:00', () => {
  const cal = { tz: 'UTC', hours: { 0: [], 1: [['20:00', '24:00']], 2: [['20:00', '24:00']], 3: [], 4: [], 5: [], 6: [] } };
  // Monday 23:00 + 90: 60 on Monday, 30 from Tuesday 20:00
  assert.equal(addBusinessMinutes(new Date('2026-01-12T23:00:00Z'), 90, cal).toISOString(), '2026-01-13T20:30:00.000Z');
});

test('addBusinessMinutes gives up on a calendar without working time', () => {
  const never = { tz: 'UTC', hours: { 0: [], 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] } };
  assert.throws(() => addBusinessMinutes(new Date('2026-01-12T10:00:00Z'), 10, never), /no working time/);
});

test('businessMinutesBetween', () => {
  const a = new Date('2026-01-15T11:30:00Z'); // Thu 17:00 IST
  const b = new Date('2026-01-19T04:00:00Z'); // Mon 09:30 IST
  assert.equal(businessMinutesBetween(a, b, IST), 60 + 9 * 60 + 30);
  assert.equal(businessMinutesBetween(b, a, IST), 0);
  assert.equal(businessMinutesBetween(a, a, IST), 0);
  assert.equal(businessMinutesBetween(a, b, null), (b - a) / 60000);
});

test('isOpen', () => {
  assert.equal(isOpen(new Date('2026-01-15T05:00:00Z'), IST), true); // Thu 10:30 IST
  assert.equal(isOpen(new Date('2026-01-15T13:00:00Z'), IST), false); // Thu 18:30 IST
  assert.equal(isOpen(new Date('2026-01-17T05:00:00Z'), IST), false); // Saturday
  assert.equal(isOpen(new Date('2026-01-15T05:00:00Z'), { ...IST, holidays: new Set(['2026-01-15']) }), false);
  assert.equal(isOpen(new Date('2026-01-17T05:00:00Z'), null), true);
});

test('showTime shows the time in the person\'s zone, from a Date or a stored text', () => {
  assert.equal(showTime(new Date('2026-01-15T20:05:00Z'), 'Asia/Kolkata'), '2026-01-16 01:35');
  assert.equal(showTime('2026-01-15 20:05:00', 'UTC'), '2026-01-15 20:05');
  assert.equal(showTime('2026-01-15 20:05:00'), '2026-01-15 20:05');
  assert.equal(showTime('2026-01-15 20:05:00', 'Not/AZone'), '2026-01-15 20:05');
  assert.equal(showTime(null), '');
  assert.equal(showTime(''), '');
});

test('showMinutes', () => {
  assert.equal(showMinutes(0), '0 min');
  assert.equal(showMinutes(45), '45 min');
  assert.equal(showMinutes(90), '1 h 30 min');
  assert.equal(showMinutes(120), '2 h');
  assert.equal(showMinutes(2880), '2 d');
  assert.equal(showMinutes(1501), '1 d 1 h 1 min');
  assert.equal(showMinutes(-90), '-1 h 30 min');
  assert.equal(showMinutes(29.6), '30 min');
});
