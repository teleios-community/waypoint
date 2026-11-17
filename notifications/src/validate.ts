export const KINDS = ['boarding', 'delayed', 'bay_changed', 'departed'] as const;
export type Kind = (typeof KINDS)[number];

/** The body of POST /notify, as the API sends it. */
export interface NotifyRequest {
  trip_id: number;
  booking_ref: string;
  to: string;
  kind: Kind;
  message: string;
}

export type Validation = { ok: true; value: NotifyRequest } | { ok: false; detail: string };

const MAX_REF = 64;
const MAX_TO = 64;
const MAX_MESSAGE = 1000;

function text(body: Record<string, unknown>, field: string, max: number): string | { detail: string } {
  const value = body[field];
  if (typeof value !== 'string' || value.trim() === '') {
    return { detail: `"${field}" must be a non-empty string` };
  }
  if (value.length > max) return { detail: `"${field}" must be at most ${max} characters` };
  return value;
}

export function validateNotify(body: unknown): Validation {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, detail: 'the body must be a JSON object' };
  }
  const b = body as Record<string, unknown>;

  // The API sends a number. A string of digits is accepted too, because bigint
  // columns reach JavaScript as strings and a caller could pass one straight through.
  const rawTrip = typeof b.trip_id === 'string' && /^[0-9]+$/.test(b.trip_id) ? Number(b.trip_id) : b.trip_id;
  if (typeof rawTrip !== 'number' || !Number.isSafeInteger(rawTrip) || rawTrip < 1) {
    return { ok: false, detail: '"trip_id" must be a positive whole number' };
  }

  const bookingRef = text(b, 'booking_ref', MAX_REF);
  if (typeof bookingRef !== 'string') return { ok: false, ...bookingRef };
  const to = text(b, 'to', MAX_TO);
  if (typeof to !== 'string') return { ok: false, ...to };
  const message = text(b, 'message', MAX_MESSAGE);
  if (typeof message !== 'string') return { ok: false, ...message };

  if (typeof b.kind !== 'string' || !(KINDS as readonly string[]).includes(b.kind)) {
    return { ok: false, detail: `"kind" must be one of ${KINDS.join(', ')}` };
  }

  return { ok: true, value: { trip_id: rawTrip, booking_ref: bookingRef, to, kind: b.kind as Kind, message } };
}
