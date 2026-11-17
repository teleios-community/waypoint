import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DemoStore } from '../src/demo.js';
import { TERMINALS, addDays, bookingRef, bookingsForTrip, buildTimetable, formatLagos, lagosDate, lagosInstant } from '../src/timetable.js';

const CODES = ['LOS-JIB', 'LOS-OSH', 'ABJ-UTK', 'IBA-CHL', 'ENU-HOL', 'PHC-WTL', 'KAN-SBG'];
const DEPARTURE_KEYS = ['id', 'destination', 'operator', 'bay', 'scheduled_at', 'status', 'delay_minutes'];

test('the seven terminals are the ones Trecho runs, and XXX-000 is not one of them', () => {
  assert.deepEqual(TERMINALS.map((t) => t.code).sort(), [...CODES].sort());
  assert.ok(!TERMINALS.some((t) => t.code === 'XXX-000'));
  for (const terminal of TERMINALS) {
    assert.ok(terminal.name.length > 0);
    assert.ok(terminal.city.length > 0);
  }
});

test('every terminal has a full day of departures, each with an operator, a destination and a bay', () => {
  const timetable = buildTimetable();
  for (const code of CODES) {
    const rows = timetable.filter((e) => e.terminal_code === code);
    assert.ok(rows.length >= 20, `${code} has ${rows.length} departures a day`);
    for (const row of rows) {
      assert.match(row.departs_at, /^([01][0-9]|2[0-3]):[0-5][0-9]$/);
      assert.ok(row.destination && row.operator && row.bay);
    }
    assert.ok(new Set(rows.map((r) => r.destination)).size >= 5, `${code} serves several destinations`);
  }
});

test('the timetable is the same every time it is built', () => {
  assert.deepEqual(buildTimetable(), buildTimetable());
});

test('time helpers: the terminals are one hour ahead of UTC', () => {
  assert.equal(lagosDate(new Date('2026-12-24T22:59:59Z')), '2026-12-24');
  assert.equal(lagosDate(new Date('2026-12-24T23:00:00Z')), '2026-12-25');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(lagosInstant('2026-12-25', '06:30').toISOString(), '2026-12-25T05:30:00.000Z');
  assert.equal(formatLagos(new Date('2026-12-25T05:30:00Z')), '2026-12-25T06:30:00+01:00');
});

test('booking references look like TRC-7F3K9Q and never repeat', () => {
  const seen = new Set<string>();
  for (let n = 0; n < 200_000; n++) {
    const ref = bookingRef(n);
    if (n < 1000) assert.match(ref, /^TRC-[0-9A-HJKMNP-TV-Z]{6}$/);
    seen.add(ref);
  }
  assert.equal(seen.size, 200_000);
});

test('every trip has exactly two bookings, with invented numbers', () => {
  for (const tripId of [1, 2, 999, 123_456]) {
    const bookings = bookingsForTrip(tripId);
    assert.equal(bookings.length, 2);
    assert.notEqual(bookings[0].booking_ref, bookings[1].booking_ref);
    for (const booking of bookings) {
      assert.match(booking.phone, /^\+23480100[0-9]{5}$/);
      assert.match(booking.passenger, /^[A-Z][a-z]+ [A-Z][a-z]+$/);
    }
    assert.deepEqual(bookingsForTrip(tripId), bookings);
  }
});

test('demo mode: every terminal has ten departures at any time of day, in order, in the same shape', async () => {
  for (let minutes = 0; minutes < 24 * 60; minutes += 17) {
    const now = new Date(Date.parse('2026-12-23T23:00:00Z') + minutes * 60_000);
    const store = new DemoStore(() => now);
    for (const code of CODES) {
      const board = await store.departures(code);
      assert.ok(board);
      assert.equal(board.length, 10, `${code} at ${now.toISOString()}`);
      for (const departure of board) {
        assert.deepEqual(Object.keys(departure), DEPARTURE_KEYS);
        assert.match(departure.scheduled_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\+01:00$/);
        assert.ok(Date.parse(departure.scheduled_at) + departure.delay_minutes * 60_000 >= now.getTime());
        assert.ok(['scheduled', 'boarding', 'delayed'].includes(departure.status));
      }
      const times = board.map((d) => Date.parse(d.scheduled_at));
      assert.deepEqual(times, [...times].sort((a, b) => a - b));
    }
  }
});

test('demo mode: the same trip keeps its id from one request to the next', async () => {
  const at = new Date('2026-12-24T09:00:00Z');
  const first = await new DemoStore(() => at).departures('LOS-JIB');
  const later = await new DemoStore(() => new Date(at.getTime() + 60_000)).departures('LOS-JIB');
  assert.ok(first && later);
  const ids = new Set(first.map((d) => d.id));
  assert.ok(later.filter((d) => ids.has(d.id)).length >= 8);
  assert.equal(await new DemoStore().departures('XXX-000'), null);
});
