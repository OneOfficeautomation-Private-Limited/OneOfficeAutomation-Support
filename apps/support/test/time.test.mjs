import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addBusinessMinutes, businessMinutesBetween, isOpen, showMinutes, WORKWEEK, zonedToUtc, localDay } from '@ooa-portals/portal-core/time.mjs';

const IN = { tz: 'Asia/Kolkata', hours: WORKWEEK, holidays: new Set(['2026-12-25']) };
const EU = { tz: 'Europe/Berlin', hours: WORKWEEK, holidays: new Set() };
const iso = (d) => d.toISOString().slice(0, 16);

test('zone conversion, including summer time', () => {
  assert.equal(new Date(zonedToUtc('2026-12-02', '09:00', 'Asia/Kolkata')).toISOString(), '2026-12-02T03:30:00.000Z');
  assert.equal(new Date(zonedToUtc('2026-07-01', '09:00', 'Europe/Berlin')).toISOString(), '2026-07-01T07:00:00.000Z');
  assert.equal(new Date(zonedToUtc('2026-12-01', '09:00', 'Europe/Berlin')).toISOString(), '2026-12-01T08:00:00.000Z');
  assert.equal(localDay(Date.parse('2026-12-02T20:00:00Z'), 'Asia/Kolkata'), '2026-12-03');
});

test('around the clock without a calendar', () => {
  assert.equal(iso(addBusinessMinutes(new Date('2026-12-05T10:00:00Z'), 240, null)), '2026-12-05T14:00');
});

test('inside working hours', () => {
  // Wed 2 Dec 2026 10:00 IST = 04:30Z; +4 h -> 14:00 IST = 08:30Z
  assert.equal(iso(addBusinessMinutes(new Date('2026-12-02T04:30:00Z'), 240, IN)), '2026-12-02T08:30');
});

test('crossing the evening and a weekend', () => {
  // Fri 4 Dec 17:00 IST (11:30Z) + 2 h -> Mon 7 Dec 10:00 IST (04:30Z)
  assert.equal(iso(addBusinessMinutes(new Date('2026-12-04T11:30:00Z'), 120, IN)), '2026-12-07T04:30');
});

test('a holiday is skipped', () => {
  // Thu 24 Dec 17:00 IST + 2 h -> Fri 25 is a holiday -> Mon 28 Dec 10:00 IST
  assert.equal(iso(addBusinessMinutes(new Date('2026-12-24T11:30:00Z'), 120, IN)), '2026-12-28T04:30');
});

test('starting at night counts from the next opening', () => {
  // Tue 1 Dec 23:00 Berlin (22:00Z) + 60 -> Wed 10:00 Berlin (09:00Z)
  assert.equal(iso(addBusinessMinutes(new Date('2026-12-01T22:00:00Z'), 60, EU)), '2026-12-02T09:00');
});

test('business minutes between two instants', () => {
  assert.equal(businessMinutesBetween(new Date('2026-12-04T11:30:00Z'), new Date('2026-12-07T04:30:00Z'), IN), 120);
  assert.equal(businessMinutesBetween(new Date('2026-12-07T04:30:00Z'), new Date('2026-12-04T11:30:00Z'), IN), 0);
});

test('open now', () => {
  assert.equal(isOpen(new Date('2026-12-02T04:30:00Z'), IN), true);
  assert.equal(isOpen(new Date('2026-12-05T04:30:00Z'), IN), false); // Saturday
});

test('minutes for people', () => {
  assert.equal(showMinutes(90), '1 h 30 min');
  assert.equal(showMinutes(2880), '2 d');
  assert.equal(showMinutes(-30), '-30 min');
});
