import { errorMessage, type Logger } from './log.js';
import type { Counter } from './metrics.js';
import type { TripDetail, TripStatus } from './store.js';
import type { Booking } from './timetable.js';

const TIMEOUT_MS = 2_000;

export function messageFor(kind: TripStatus, trip: TripDetail): string {
  const time = trip.scheduled_at.slice(11, 16);
  switch (kind) {
    case 'boarding':
      return `Your coach to ${trip.destination} is boarding at bay ${trip.bay}, ${trip.terminal_name}.`;
    case 'delayed':
      return trip.delay_minutes > 0
        ? `Your ${time} coach to ${trip.destination} from ${trip.terminal_name} is delayed by ${trip.delay_minutes} minutes.`
        : `Your ${time} coach to ${trip.destination} from ${trip.terminal_name} is delayed.`;
    case 'bay_changed':
      return `Your ${time} coach to ${trip.destination} now leaves from bay ${trip.bay}, ${trip.terminal_name}.`;
    case 'departed':
      return `Your coach to ${trip.destination} has left ${trip.terminal_name}.`;
  }
}

// Tells the notifications service about a status change: one call per booking on the trip.
// Best effort. One short attempt each, no retry, and a failure never undoes the status change.
// A passenger whose call fails is not told. That is a known limitation of this design.
export class Notifier {
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly baseUrl: string,
    private readonly log: Logger,
    private readonly failures: Counter,
  ) {}

  // Returns straight away. The calls carry on in the background.
  dispatch(trip: TripDetail, bookings: readonly Booking[], kind: TripStatus, requestId: string): void {
    const message = messageFor(kind, trip);
    for (const booking of bookings) {
      const call = this.send({ trip_id: trip.id, booking_ref: booking.booking_ref, to: booking.phone, kind, message }, requestId);
      this.pending.add(call);
      void call.finally(() => this.pending.delete(call));
    }
  }

  // Lets calls that have started finish. Used on shutdown, and by the tests.
  async settle(): Promise<void> {
    await Promise.allSettled([...this.pending]);
  }

  private async send(body: { trip_id: number; booking_ref: string; to: string; kind: string; message: string }, requestId: string): Promise<void> {
    try {
      const response = await fetch(`${this.baseUrl}/notify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-request-id': requestId },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      // Read the body so the connection can be reused.
      await response.arrayBuffer().catch(() => undefined);
      if (!response.ok) throw new Error(`notifications answered ${response.status}`);
    } catch (err) {
      this.failures.inc();
      const cause = err instanceof Error && err.cause !== undefined ? errorMessage(err.cause) : undefined;
      this.log.warn('notification not sent', {
        request_id: requestId,
        trip_id: body.trip_id,
        booking_ref: body.booking_ref,
        kind: body.kind,
        error: err instanceof Error && err.name === 'TimeoutError' ? `no answer within ${TIMEOUT_MS} ms` : errorMessage(err),
        ...(cause ? { cause } : {}),
      });
    }
  }
}
