// Reference data: Trecho's seven terminals and the repeating daily timetable.
// The same data seeds the database and backs DEMO_MODE, so the two can't drift apart.
// Operators, passengers and phone numbers are invented.

export interface Terminal {
  code: string;
  name: string;
  city: string;
}

export const TERMINALS: readonly Terminal[] = [
  { code: 'LOS-JIB', name: 'Jibowu', city: 'Lagos' },
  { code: 'LOS-OSH', name: 'Oshodi', city: 'Lagos' },
  { code: 'ABJ-UTK', name: 'Utako', city: 'Abuja' },
  { code: 'IBA-CHL', name: 'Challenge', city: 'Ibadan' },
  { code: 'ENU-HOL', name: 'Holy Ghost', city: 'Enugu' },
  { code: 'PHC-WTL', name: 'Waterlines', city: 'Port Harcourt' },
  { code: 'KAN-SBG', name: 'Sabon Gari', city: 'Kano' },
];

// One line of the timetable: a coach to `destination` leaves `bay` every `every` minutes from `first` to `last`.
type Service = readonly [destination: string, operator: string, bay: string, first: string, last: string, every: number];

const SERVICES: Record<string, readonly Service[]> = {
  'LOS-JIB': [
    ['Abuja', 'Sahel Line', '4', '06:30', '20:30', 120],
    ['Ibadan', 'Oluyole Travels', '1', '05:15', '21:45', 45],
    ['Benin City', 'Niger Crown Coaches', '6', '06:00', '18:00', 120],
    ['Enugu', 'Coal City Liners', '7', '06:15', '18:15', 180],
    ['Port Harcourt', 'Garden City Express', '8', '06:45', '17:15', 210],
    ['Kano', 'Arewa Star Transport', '9', '07:00', '21:00', 420],
    ['Oshodi', 'Lagoon Shuttle', '2', '05:00', '23:30', 30],
  ],
  'LOS-OSH': [
    ['Jibowu', 'Lagoon Shuttle', '1', '05:10', '23:40', 30],
    ['Ikeja', 'Lagoon Shuttle', '2', '05:20', '22:50', 30],
    ['Abeokuta', 'Oluyole Travels', '3', '06:00', '20:00', 60],
    ['Ibadan', 'Oluyole Travels', '4', '05:45', '21:15', 90],
    ['Abuja', 'Sahel Line', '5', '07:00', '19:00', 180],
    ['Benin City', 'Niger Crown Coaches', '6', '06:30', '16:30', 150],
    ['Onitsha', 'Coal City Liners', '7', '06:40', '15:40', 180],
  ],
  'ABJ-UTK': [
    ['Lagos', 'Sahel Line', '3', '06:30', '20:30', 120],
    ['Kaduna', 'Arewa Star Transport', '1', '05:30', '21:00', 45],
    ['Kano', 'Arewa Star Transport', '2', '06:00', '18:00', 120],
    ['Jos', 'Arewa Star Transport', '5', '06:45', '17:15', 210],
    ['Enugu', 'Coal City Liners', '6', '07:00', '16:00', 180],
    ['Lokoja', 'Niger Crown Coaches', '7', '06:15', '19:15', 120],
    ['Wuse', 'Capital Loop', '8', '05:15', '23:15', 30],
  ],
  'IBA-CHL': [
    ['Lagos', 'Oluyole Travels', '1', '05:00', '21:30', 45],
    ['Abeokuta', 'Oluyole Travels', '2', '06:10', '19:10', 60],
    ['Ilorin', 'Oluyole Travels', '3', '06:30', '18:30', 90],
    ['Akure', 'Niger Crown Coaches', '4', '06:45', '17:45', 120],
    ['Abuja', 'Sahel Line', '5', '07:15', '15:15', 240],
    ['Bodija', 'Seven Hills Bus', '6', '05:30', '22:30', 30],
  ],
  'ENU-HOL': [
    ['Onitsha', 'Coal City Liners', '1', '05:30', '21:00', 45],
    ['Owerri', 'Coal City Liners', '2', '06:00', '19:00', 60],
    ['Port Harcourt', 'Garden City Express', '3', '06:20', '18:20', 90],
    ['Lagos', 'Coal City Liners', '4', '06:15', '18:15', 180],
    ['Abuja', 'Coal City Liners', '5', '07:00', '16:00', 180],
    ['Abakaliki', 'Udi Hills Shuttle', '6', '05:45', '21:45', 40],
    ['New Haven', 'Udi Hills Shuttle', '7', '05:20', '22:50', 30],
  ],
  'PHC-WTL': [
    ['Aba', 'Garden City Express', '1', '05:30', '21:00', 45],
    ['Uyo', 'Garden City Express', '2', '06:00', '19:00', 60],
    ['Owerri', 'Garden City Express', '3', '06:15', '18:15', 90],
    ['Enugu', 'Garden City Express', '4', '06:20', '18:20', 90],
    ['Lagos', 'Garden City Express', '5', '06:45', '17:15', 210],
    ['Calabar', 'Niger Crown Coaches', '6', '07:00', '16:00', 180],
    ['Rumuola', 'Bonny Link', '7', '05:15', '23:15', 30],
  ],
  'KAN-SBG': [
    ['Kaduna', 'Arewa Star Transport', '1', '05:30', '20:30', 60],
    ['Zaria', 'Arewa Star Transport', '2', '05:45', '21:15', 45],
    ['Abuja', 'Arewa Star Transport', '3', '06:00', '18:00', 120],
    ['Katsina', 'Sahel Line', '4', '06:30', '18:30', 90],
    ['Maiduguri', 'Sahel Line', '5', '07:00', '13:00', 360],
    ['Lagos', 'Arewa Star Transport', '6', '07:00', '21:00', 420],
    ['Nassarawa', 'Dala Metro', '7', '05:15', '23:15', 30],
  ],
};

export interface TimetableEntry {
  terminal_code: string;
  destination: string;
  operator: string;
  bay: string;
  // Local time at the terminal (Africa/Lagos), as HH:MM.
  departs_at: string;
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h as number) * 60 + (m as number);
}

function toClock(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

// The full daily timetable, in a stable order: terminal by terminal, earliest departure first.
export function buildTimetable(): TimetableEntry[] {
  const entries: TimetableEntry[] = [];
  for (const terminal of TERMINALS) {
    const rows: TimetableEntry[] = [];
    for (const [destination, operator, bay, first, last, every] of SERVICES[terminal.code] ?? []) {
      for (let t = toMinutes(first); t <= toMinutes(last); t += every) {
        rows.push({ terminal_code: terminal.code, destination, operator, bay, departs_at: toClock(t) });
      }
    }
    rows.sort((a, b) => a.departs_at.localeCompare(b.departs_at) || a.destination.localeCompare(b.destination));
    entries.push(...rows);
  }
  return entries;
}

// ---- Time. Every terminal is in Nigeria: UTC+1 all year, no daylight saving. ----

export const LAGOS_OFFSET_MINUTES = 60;

// The calendar date at the terminals, as YYYY-MM-DD.
export function lagosDate(at: Date): string {
  return new Date(at.getTime() + LAGOS_OFFSET_MINUTES * 60_000).toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

// The instant a departure at local time `departsAt` on local date `date` happens.
export function lagosInstant(date: string, departsAt: string): Date {
  return new Date(Date.parse(`${date}T${departsAt}:00Z`) - LAGOS_OFFSET_MINUTES * 60_000);
}

// An instant written the way the API returns it: local time with its offset, 2026-11-17T06:30:00+01:00.
export function formatLagos(at: Date): string {
  return new Date(at.getTime() + LAGOS_OFFSET_MINUTES * 60_000).toISOString().slice(0, 19) + '+01:00';
}

// ---- Bookings. Every trip gets exactly two, so one status change means two notifications. ----

export interface Booking {
  booking_ref: string;
  passenger: string;
  phone: string;
}

const FIRST_NAMES = [
  'Chidi', 'Amaka', 'Segun', 'Bisi', 'Kelechi', 'Yetunde', 'Sani', 'Zainab', 'Efe', 'Osas',
  'Tamuno', 'Ibim', 'Nkem', 'Uche', 'Folake', 'Kunle', 'Halima', 'Bashir', 'Blessing', 'Daniel',
] as const;

const LAST_NAMES = [
  'Okafor', 'Adebayo', 'Balogun', 'Ibekwe', 'Lawal', 'Danjuma', 'Ogunleye', 'Etim', 'Nwachukwu', 'Abubakar',
  'Oyelaran', 'Igwe', 'Yusuf', 'Akpan', 'Omoregie', 'Olatunji', 'Garba', 'Onyeka', 'Ajayi', 'Briggs',
] as const;

// No I, L, O or U: a reference is read out over the phone.
const REF_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const REF_SPACE = 2 ** 30;

// A reference such as TRC-7F3K9Q. The mapping from number to reference is one-to-one, so two bookings never share one.
export function bookingRef(n: number): string {
  // An odd multiplier makes this a permutation of 0..2^30-1; it only stops consecutive bookings looking consecutive.
  let x = ((n % REF_SPACE) * 2_654_435 + 918_273) % REF_SPACE;
  let ref = '';
  for (let i = 0; i < 6; i++) {
    ref = REF_ALPHABET[x % 32] + ref;
    x = Math.floor(x / 32);
  }
  return `TRC-${ref}`;
}

// The two bookings on a trip, always the same for the same trip.
export function bookingsForTrip(tripId: number): [Booking, Booking] {
  const make = (k: 0 | 1): Booking => {
    const n = tripId * 2 + k;
    const first = FIRST_NAMES[(n * 7) % FIRST_NAMES.length] as string;
    const last = LAST_NAMES[(n * 13 + Math.floor(n / FIRST_NAMES.length)) % LAST_NAMES.length] as string;
    // Invented numbers, all on one made-up block. Nothing in Waypoint ever dials or texts them.
    const phone = `+23480100${String((n * 7919) % 100_000).padStart(5, '0')}`;
    return { booking_ref: bookingRef(n), passenger: `${first} ${last}`, phone };
  };
  return [make(0), make(1)];
}
