import type { Departure, Store, TripSummary } from './store.js';
import { TERMINALS, addDays, buildTimetable, formatLagos, lagosDate, lagosInstant, type Terminal, type TimetableEntry } from './timetable.js';

// DEMO_MODE: the same timetable, held in memory, with no database. It is read-only, and the
// answers have the same shape as the real ones. It exists for the public demo page.
export class DemoStore implements Store {
  private readonly timetable: TimetableEntry[] = buildTimetable();

  constructor(private readonly now: () => Date = () => new Date()) {}

  async ready(): Promise<boolean> {
    return true;
  }

  up(): number {
    return 1;
  }

  async terminals(): Promise<Terminal[]> {
    return [...TERMINALS].sort((a, b) => a.code.localeCompare(b.code));
  }

  async departures(terminal: string): Promise<Departure[] | null> {
    if (!TERMINALS.some((t) => t.code === terminal)) return null;
    const now = this.now();
    const today = lagosDate(now);
    const board: { at: Date; departure: Departure }[] = [];
    for (const date of [today, addDays(today, 1)]) {
      // A stable number for the day, so the same trip has the same id on every request.
      const day = Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000);
      this.timetable.forEach((entry, index) => {
        if (entry.terminal_code !== terminal) return;
        const at = lagosInstant(date, entry.departs_at);
        const id = (day % 100_000) * 1_000 + index + 1;
        // Nothing changes a trip's status here, so a few are shown delayed, always the same few.
        const delay = id % 9 === 0 ? [10, 15, 20, 30][id % 4] as number : 0;
        if (at.getTime() + delay * 60_000 < now.getTime()) return;
        const minutesAway = (at.getTime() - now.getTime()) / 60_000;
        const status = delay > 0 ? 'delayed' : minutesAway <= 10 ? 'boarding' : 'scheduled';
        board.push({
          at,
          departure: {
            id,
            destination: entry.destination,
            operator: entry.operator,
            bay: entry.bay,
            scheduled_at: formatLagos(at),
            status,
            delay_minutes: delay,
          },
        });
      });
    }
    board.sort((a, b) => a.at.getTime() - b.at.getTime() || a.departure.id - b.departure.id);
    return board.slice(0, 10).map((row) => row.departure);
  }

  async upcomingTrips(): Promise<TripSummary[]> {
    return [];
  }

  async setTripStatus(): Promise<null> {
    return null;
  }
}
