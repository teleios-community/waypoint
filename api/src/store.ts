import type { Booking, Terminal } from './timetable.js';

export const STATUSES = ['boarding', 'delayed', 'bay_changed', 'departed'] as const;
export type TripStatus = (typeof STATUSES)[number];

// One row of a departures board, exactly as GET /api/departures returns it.
export interface Departure {
  id: number;
  destination: string;
  operator: string;
  bay: string;
  scheduled_at: string;
  status: string;
  delay_minutes: number;
}

export interface TripSummary {
  id: number;
  terminal: string;
  status: string;
}

export interface TripDetail extends Departure {
  terminal: string;
  terminal_name: string;
}

export interface StatusChange {
  status: TripStatus;
  delay_minutes?: number;
  bay?: string;
}

// The data is somewhere we can't reach right now. Routes turn this into a 503.
export class StoreUnavailable extends Error {
  constructor(message = 'database unavailable') {
    super(message);
    this.name = 'StoreUnavailable';
  }
}

export interface Store {
  // Whether the data can be read right now. Backs /readyz.
  ready(): Promise<boolean>;
  // 1 or 0, read without touching the database. Backs the waypoint_database_up gauge.
  up(): number;
  terminals(): Promise<Terminal[]>;
  // The next ten departures, or null when no such terminal exists.
  departures(terminal: string): Promise<Departure[] | null>;
  upcomingTrips(limit: number): Promise<TripSummary[]>;
  // The updated trip and its bookings, or null when no such trip exists.
  setTripStatus(id: number, change: StatusChange): Promise<{ trip: TripDetail; bookings: Booking[] } | null>;
}
