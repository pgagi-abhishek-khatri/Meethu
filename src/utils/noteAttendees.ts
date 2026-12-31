import { isEventGuest } from "../helpers/eventAttendees";
import type { CalendarAttendee } from "../types/calendar";

function isAttendee(value: unknown): value is CalendarAttendee {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { email?: unknown }).email === "string"
  );
}

/** A note's `participants` column (JSON), or [] when it is missing or malformed. */
export function parseNoteParticipants(raw: string | null | undefined): CalendarAttendee[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isAttendee) : [];
  } catch {
    return [];
  }
}

/**
 * The note's attendees plus a linked event's guests: existing people stay
 * first and as they are, guests are matched by email, and rooms and declined
 * guests are left out. Guests this adds are tagged with the event, so removing
 * it takes exactly them off again; the user (`self`, only ever passed on their
 * own note) is not, since they recorded the note whichever event it links.
 */
export function mergeEventAttendees(
  current: CalendarAttendee[],
  incoming: CalendarAttendee[],
  eventId: string
): CalendarAttendee[] {
  const merged = [...current];
  const byEmail = new Map(
    merged.map((attendee) => [attendee.email.toLowerCase().trim(), attendee])
  );
  for (const guest of incoming) {
    if (!isAttendee(guest) || !isEventGuest(guest)) continue;
    const email = guest.email.toLowerCase().trim();
    if (!email || byEmail.has(email)) continue;
    const added: CalendarAttendee = {
      email,
      displayName: guest.displayName || null,
      responseStatus: guest.responseStatus ?? null,
      self: Boolean(guest.self),
      ...(guest.self ? {} : { addedByEvent: eventId }),
    };
    merged.push(added);
    byEmail.set(email, added);
  }
  return merged;
}

/** The attendees left when the event is removed: everyone it didn't add. */
export function removeEventAttendees(
  attendees: CalendarAttendee[],
  eventId: string
): CalendarAttendee[] {
  return attendees.filter((attendee) => attendee.addedByEvent !== eventId);
}
