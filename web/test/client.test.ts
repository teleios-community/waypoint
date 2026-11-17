import assert from 'node:assert/strict';
import { test } from 'node:test';

// The browser scripts are plain modules, so the parts that don't touch the page can be loaded here.
const site = new URL('../src/public/', import.meta.url);

test('the picker offers the seven terminals, and Jibowu is the default', async () => {
  const terminals = (await import(new URL('terminals.js', site).href)) as {
    TERMINALS: { code: string; name: string; city: string }[];
    DEFAULT_TERMINAL: string;
    findTerminal(code: string): unknown;
  };
  assert.deepEqual(
    terminals.TERMINALS.map((t) => t.code).sort(),
    ['ABJ-UTK', 'ENU-HOL', 'IBA-CHL', 'KAN-SBG', 'LOS-JIB', 'LOS-OSH', 'PHC-WTL'],
  );
  assert.equal(terminals.DEFAULT_TERMINAL, 'LOS-JIB');
  assert.deepEqual(terminals.findTerminal('LOS-JIB'), { code: 'LOS-JIB', name: 'Jibowu', city: 'Lagos' });
  assert.equal(terminals.findTerminal('XXX-000'), undefined);
});

test('only a list of departures is drawn: an error body or a string is not', async () => {
  const board = (await import(new URL('board.js', site).href)) as { isDepartureList(value: unknown): boolean; formatClock(at: Date): string };
  const departure = { id: 1, destination: 'Abuja', operator: 'Sahel Line', bay: '4', scheduled_at: '2026-12-24T06:30:00+01:00', status: 'scheduled', delay_minutes: 0 };
  assert.equal(board.isDepartureList([departure]), true);
  assert.equal(board.isDepartureList([]), true);
  assert.equal(board.isDepartureList({ error: 'unknown_terminal' }), false);
  assert.equal(board.isDepartureList('<html>Bad gateway</html>'), false);
  assert.equal(board.isDepartureList([{ id: 1 }]), false);
  assert.equal(board.isDepartureList(null), false);
  assert.equal(board.formatClock(new Date('2026-12-24T05:30:09Z')), '06:30:09', 'times are shown as they are at the terminal');
});

test('the counts above the board add up the departures by what the page calls their status', async () => {
  const board = (await import(new URL('board.js', site).href)) as { summarise(departures: unknown[]): Record<string, number> };
  const at = '2026-12-24T06:30:00+01:00';
  const departure = (status: string, delay_minutes = 0) => ({ id: 1, destination: 'Abuja', operator: 'Sahel Line', bay: '4', scheduled_at: at, status, delay_minutes });
  assert.deepEqual(
    board.summarise([departure('scheduled'), departure('scheduled'), departure('boarding'), departure('delayed', 20), departure('bay_changed'), departure('departed'), departure('something new')]),
    { ontime: 3, boarding: 1, delayed: 1, changed: 1, departed: 1 },
    'an unknown status is shown as on time, so it is counted as on time',
  );
  assert.deepEqual(board.summarise([]), { ontime: 0, boarding: 0, delayed: 0, changed: 0, departed: 0 });
});
