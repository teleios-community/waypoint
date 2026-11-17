// Turns the API's answer into rows on the page.

export interface Departure {
  id: number;
  destination: string;
  operator: string;
  bay: string;
  scheduled_at: string;
  status: string;
  delay_minutes: number;
}

const ZONE = 'Africa/Lagos';
const clock = new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const clockWithSeconds = new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const weekday = new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, weekday: 'short' });
const calendarDay = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });

export function formatClock(at: Date): string {
  return clockWithSeconds.format(at);
}

// "06:30", or "Tue 06:30" when the coach leaves on another day.
function departureTime(at: Date, now: Date): string {
  const time = clock.format(at);
  return calendarDay.format(at) === calendarDay.format(now) ? time : `${weekday.format(at)} ${time}`;
}

function statusText(departure: Departure): { label: string; kind: StatusKind } {
  switch (departure.status) {
    case 'boarding':
      return { label: 'Boarding', kind: 'boarding' };
    case 'delayed': {
      if (departure.delay_minutes <= 0) return { label: 'Delayed', kind: 'delayed' };
      const expected = new Date(Date.parse(departure.scheduled_at) + departure.delay_minutes * 60_000);
      return { label: `Delayed ${departure.delay_minutes} min, now ${clock.format(expected)}`, kind: 'delayed' };
    }
    case 'bay_changed':
      return { label: 'Bay changed', kind: 'changed' };
    case 'departed':
      return { label: 'Departed', kind: 'departed' };
    default:
      return { label: 'On time', kind: 'ontime' };
  }
}

// The roles keep the table a table for screen readers when a narrow screen lays the rows out as cards.
function cell(text: string, className?: string): HTMLTableCellElement {
  const td = document.createElement('td');
  td.setAttribute('role', 'cell');
  td.textContent = text;
  if (className) td.className = className;
  return td;
}

export type StatusKind = 'ontime' | 'boarding' | 'delayed' | 'changed' | 'departed';

// How many departures are in each state: the counts above the board.
export function summarise(departures: readonly Departure[]): Record<StatusKind, number> {
  const counts: Record<StatusKind, number> = { ontime: 0, boarding: 0, delayed: 0, changed: 0, departed: 0 };
  for (const departure of departures) counts[statusText(departure).kind] += 1;
  return counts;
}

export function renderBoard(body: HTMLTableSectionElement, departures: readonly Departure[], now: Date): void {
  const rows = departures.map((departure) => {
    const row = document.createElement('tr');
    row.setAttribute('role', 'row');
    const status = statusText(departure);
    const badge = document.createElement('span');
    badge.className = `status status-${status.kind}`;
    badge.textContent = status.label;
    // The bay number sits on a plate, like the sign over the bay. The cell's text is still just the number.
    const bayCell = cell('', 'bay');
    const plate = document.createElement('span');
    plate.className = 'bay-plate';
    plate.textContent = departure.bay;
    bayCell.append(plate);
    const statusCell = cell('', 'status-cell');
    statusCell.append(badge);
    row.append(
      cell(departureTime(new Date(departure.scheduled_at), now), 'time'),
      cell(departure.destination, 'destination'),
      cell(departure.operator, 'operator'),
      bayCell,
      statusCell,
    );
    return row;
  });
  body.replaceChildren(...rows);
}

// Checks that an answer from the API is a list of departures before anything is drawn from it.
export function isDepartureList(value: unknown): value is Departure[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as Departure).destination === 'string' &&
        typeof (item as Departure).scheduled_at === 'string' &&
        typeof (item as Departure).status === 'string',
    )
  );
}
