import { randomUUID } from "node:crypto";
import { ConditionalCheckFailedException, TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { ddb, DeleteCommand, GetCommand, PutCommand, TransactWriteCommand, TABLE, queryType, getSettings } from "../../lib/db.js";
import { ApiError, assertDate, daysBetween, todayISO, type Caller } from "../../lib/http.js";
import { getProfile } from "../../lib/users.js";
import { sendSms } from "../../lib/sms.js";
import { APP_NAME, PRIORITY_USER_LABEL_POSSESSIVE, PROPERTY_NOUN } from "../../lib/branding.js";

export interface Reservation {
  id: string;
  startDate: string;
  endDate: string;
  createdBy: string;
  createdByName: string;
  attendees: string;
  notes: string;
  status: "active" | "cancelled";
  createdAt: string;
}

export async function listReservations(): Promise<Reservation[]> {
  const all = await queryType<Reservation>("RESERVATION");
  return all.filter((r) => r.status === "active").sort((a, b) => a.startDate.localeCompare(b.startDate));
}

async function getReservation(id: string): Promise<Reservation> {
  const res = await ddb.send(new GetCommand({ TableName: TABLE, Key: { PK: `RES#${id}`, SK: "META" } }));
  if (!res.Item || (res.Item as Reservation).status !== "active") throw new ApiError(404, "Reservation not found");
  return res.Item as Reservation;
}

function reservationItem(r: Reservation): Record<string, unknown> {
  return { PK: `RES#${r.id}`, SK: "META", GSI1PK: "RESERVATION", GSI1SK: r.startDate, ...r };
}

/** Write condition: only touch a reservation that is still active (no resurrecting a cancel). */
const STILL_ACTIVE = {
  ConditionExpression: "#status = :active",
  ExpressionAttributeNames: { "#status": "status" },
  ExpressionAttributeValues: { ":active": "active" },
};

/** Plain write for changes that do not move dates. Fails with 409 if the reservation was cancelled meanwhile. */
async function saveIfActive(r: Reservation): Promise<void> {
  try {
    await ddb.send(new PutCommand({ TableName: TABLE, Item: reservationItem(r), ...STILL_ACTIVE }));
  } catch (err) {
    if (err instanceof ConditionalCheckFailedException) throw changedUnderneath();
    throw err;
  }
}

function changedUnderneath(): ApiError {
  return new ApiError(409, "This reservation was cancelled or changed while you were editing it. Reload and try again.");
}

/*
 * Night locks close the check-then-write race on overlapping bookings.
 *
 * The overlap check reads the GSI (eventually consistent) and then writes, so two members booking
 * the same dates at once could both pass it. Every write that sets a reservation's dates now also
 * puts one `RESLOCK#<YYYY-MM-DD>` / `LOCK` item per night, in the same TransactWriteItems call,
 * conditional on the night being free (or already held by this reservation). Nights are the
 * half-open [startDate, endDate), so same-day turnover takes no shared lock.
 *
 * Reservations created before locks existed have none; the overlap query stays the first check
 * and still catches them, so no data migration is needed. They gain locks the next time their
 * dates are edited.
 *
 * Locks are released *after* a cancel or date change commits, best effort. A lock left behind
 * (Lambda died, delete failed) is stale: its owner no longer covers that night. A booking that
 * trips over a lock checks the owner with consistent reads and reclaims stale ones, guarded by
 * the lock's per-write token so a lock re-taken in the meantime is never deleted.
 */

/** One transaction holds at most 100 items: the reservation plus one lock per night. */
export const MAX_NIGHTS = 99;

/** The nights a stay occupies: every date in [startDate, endDate). Pure date arithmetic in UTC. */
export function nightsOf(startDate: string, endDate: string): string[] {
  const nights: string[] = [];
  for (let t = Date.parse(startDate); t < Date.parse(endDate); t += 86_400_000) {
    nights.push(new Date(t).toISOString().slice(0, 10));
  }
  return nights;
}

const lockKey = (night: string) => ({ PK: `RESLOCK#${night}`, SK: "LOCK" });

function conflictError(r: Reservation): ApiError {
  return new ApiError(409, `Those dates overlap ${r.createdByName}'s reservation (${r.startDate} to ${r.endDate})`);
}

/**
 * Atomically write `r` together with locks on all of its nights. `reservationCondition` guards the
 * reservation item itself (must not exist for a create, must still be active for an edit).
 */
async function writeWithLocks(
  r: Reservation,
  reservationCondition: { ConditionExpression: string; ExpressionAttributeNames?: Record<string, string>; ExpressionAttributeValues?: Record<string, unknown> },
  retried = false
): Promise<void> {
  const nights = nightsOf(r.startDate, r.endDate);
  const lockToken = randomUUID();
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          { Put: { TableName: TABLE, Item: reservationItem(r), ...reservationCondition } },
          ...nights.map((night) => ({
            Put: {
              TableName: TABLE,
              Item: { ...lockKey(night), reservationId: r.id, night, lockToken },
              ConditionExpression: "attribute_not_exists(PK) OR reservationId = :rid",
              ExpressionAttributeValues: { ":rid": r.id },
            },
          })),
        ],
      })
    );
  } catch (err) {
    if (!(err instanceof TransactionCanceledException)) throw err;
    const reasons = err.CancellationReasons ?? [];
    if (reasons[0]?.Code === "ConditionalCheckFailed") throw changedUnderneath();
    const taken = nights.filter((_, i) => reasons[i + 1]?.Code === "ConditionalCheckFailed");
    if (taken.length === 0) {
      // TransactionConflict etc.: another booking touched the same nights at the same instant.
      throw new ApiError(409, "Someone else is booking overlapping dates right now. Try again in a moment.");
    }
    const holder = await reclaimStaleLocks(taken);
    if (holder) throw conflictError(holder);
    if (retried) throw new ApiError(409, "Those dates were just booked by someone else. Reload and try again.");
    return writeWithLocks(r, reservationCondition, true);
  }
}

/**
 * For locks that blocked a booking: return the live reservation holding one, or delete the stale
 * ones (owner gone, cancelled, or no longer covering that night) and return null.
 */
async function reclaimStaleLocks(nights: string[]): Promise<Reservation | null> {
  for (const night of nights) {
    const lock = (await ddb.send(new GetCommand({ TableName: TABLE, Key: lockKey(night), ConsistentRead: true }))).Item;
    if (!lock) continue;
    const owner = (
      await ddb.send(new GetCommand({ TableName: TABLE, Key: { PK: `RES#${lock.reservationId}`, SK: "META" }, ConsistentRead: true }))
    ).Item as Reservation | undefined;
    if (owner && owner.status === "active" && owner.startDate <= night && night < owner.endDate) return owner;
    try {
      await ddb.send(
        new DeleteCommand({
          TableName: TABLE,
          Key: lockKey(night),
          ConditionExpression: "lockToken = :tok",
          ExpressionAttributeValues: { ":tok": lock.lockToken },
        })
      );
    } catch (err) {
      // Re-taken since we read it: the retry will see the new holder.
      if (!(err instanceof ConditionalCheckFailedException)) throw err;
    }
  }
  return null;
}

/** Best-effort release of this reservation's locks on `nights`. Leftovers are reclaimed lazily. */
async function releaseLocks(reservationId: string, nights: string[]): Promise<void> {
  const results = await Promise.allSettled(
    nights.map((night) =>
      ddb.send(
        new DeleteCommand({
          TableName: TABLE,
          Key: lockKey(night),
          ConditionExpression: "attribute_not_exists(PK) OR reservationId = :rid",
          ExpressionAttributeValues: { ":rid": reservationId },
        })
      )
    )
  );
  const failed = results.filter((x) => x.status === "rejected" && !(x.reason instanceof ConditionalCheckFailedException));
  if (failed.length > 0) {
    console.error(`reservations: ${failed.length} lock release(s) failed for ${reservationId}; they will be reclaimed on demand`);
  }
}

/** Half-open interval overlap: same-day turnover (one ends the day another starts) is allowed. */
function findConflict(all: Reservation[], startDate: string, endDate: string, excludeId?: string): Reservation | undefined {
  return all.find(
    (r) => r.status === "active" && r.id !== excludeId && startDate < r.endDate && r.startDate < endDate
  );
}

async function validateDatesAndRules(
  caller: Caller,
  startDate: string,
  endDate: string,
  excludeId?: string
): Promise<void> {
  if (endDate <= startDate) throw new ApiError(400, "endDate must be after startDate");
  if (daysBetween(startDate, endDate) > MAX_NIGHTS) throw new ApiError(400, `Reservations can be at most ${MAX_NIGHTS} nights`);
  if (startDate < todayISO()) throw new ApiError(400, "Reservations cannot start in the past");

  const all = await queryType<Reservation>("RESERVATION");
  const conflict = findConflict(all, startDate, endDate, excludeId);
  if (conflict) throw conflictError(conflict);

  const settings = await getSettings();
  if (settings.priorityUserId && caller.sub !== settings.priorityUserId) {
    const daysUntilStart = daysBetween(todayISO(), startDate);
    if (daysUntilStart > settings.priorityWindowDays) {
      const opensOn = new Date(Date.parse(startDate) - settings.priorityWindowDays * 86_400_000).toISOString().slice(0, 10);
      throw new ApiError(
        409,
        `Those dates are still in ${PRIORITY_USER_LABEL_POSSESSIVE} first-look window. They open to everyone on ${opensOn} (${settings.priorityWindowDays} days before arrival) unless they are claimed first.`
      );
    }
  }
}

interface ReservationInput {
  startDate?: unknown;
  endDate?: unknown;
  attendees?: unknown;
  notes?: unknown;
}

export async function createReservation(caller: Caller, body: ReservationInput): Promise<Reservation> {
  const startDate = assertDate(body.startDate, "startDate");
  const endDate = assertDate(body.endDate, "endDate");
  await validateDatesAndRules(caller, startDate, endDate);
  const profile = await getProfile(caller.sub);
  const r: Reservation = {
    id: randomUUID(),
    startDate,
    endDate,
    createdBy: caller.sub,
    createdByName: profile?.name ?? caller.name,
    attendees: typeof body.attendees === "string" ? body.attendees : "",
    notes: typeof body.notes === "string" ? body.notes : "",
    status: "active",
    createdAt: new Date().toISOString(),
  };
  await writeWithLocks(r, { ConditionExpression: "attribute_not_exists(PK)" });
  return r;
}

export async function updateReservation(caller: Caller, id: string, body: ReservationInput): Promise<Reservation> {
  const existing = await getReservation(id);
  if (existing.createdBy !== caller.sub && !caller.isAdmin) throw new ApiError(403, "Only the creator or an admin can edit a reservation");
  const startDate = body.startDate !== undefined ? assertDate(body.startDate, "startDate") : existing.startDate;
  const endDate = body.endDate !== undefined ? assertDate(body.endDate, "endDate") : existing.endDate;
  const datesChanged = startDate !== existing.startDate || endDate !== existing.endDate;
  if (datesChanged) {
    await validateDatesAndRules(caller, startDate, endDate, id);
  }
  const updated: Reservation = {
    ...existing,
    startDate,
    endDate,
    attendees: typeof body.attendees === "string" ? body.attendees : existing.attendees,
    notes: typeof body.notes === "string" ? body.notes : existing.notes,
  };
  if (datesChanged) {
    await writeWithLocks(updated, STILL_ACTIVE);
    const kept = new Set(nightsOf(startDate, endDate));
    await releaseLocks(id, nightsOf(existing.startDate, existing.endDate).filter((n) => !kept.has(n)));
    await notifyVacancyChange(existing);
  } else {
    await saveIfActive(updated);
  }
  return updated;
}

export async function cancelReservation(caller: Caller, id: string): Promise<void> {
  const existing = await getReservation(id);
  if (existing.createdBy !== caller.sub && !caller.isAdmin) throw new ApiError(403, "Only the creator or an admin can cancel a reservation");
  await saveIfActive({ ...existing, status: "cancelled" });
  await releaseLocks(id, nightsOf(existing.startDate, existing.endDate));
  await notifyVacancyChange(existing);
}

/**
 * After a reservation is cancelled or moved, tell the next upcoming visitor if the
 * vacancy gap before their stay now exceeds the yardwork threshold (PRD 5.2).
 */
async function notifyVacancyChange(changed: Reservation): Promise<void> {
  const settings = await getSettings();
  const today = todayISO();
  const active = (await queryType<Reservation>("RESERVATION")).filter((r) => r.status === "active");
  const next = active
    .filter((r) => r.startDate >= changed.startDate && r.startDate >= today)
    .sort((a, b) => a.startDate.localeCompare(b.startDate))[0];
  if (!next || next.createdBy === changed.createdBy) return;
  const priorCheckouts = active.filter((r) => r.endDate <= next.startDate).map((r) => r.endDate).sort();
  const lastCheckout = priorCheckouts[priorCheckouts.length - 1] ?? null;
  const gap = lastCheckout ? daysBetween(lastCheckout, next.startDate) : Infinity;
  if (gap <= settings.vacancyThresholdDays) return;
  const profile = await getProfile(next.createdBy);
  await sendSms({
    userId: next.createdBy,
    phone: profile?.phone,
    consent: profile?.smsConsent,
    type: "vacancy_change",
    message: `${APP_NAME}: a reservation change means the ${PROPERTY_NOUN} will now sit empty for ${
      gap === Infinity ? "a long stretch" : `${gap} days`
    } before your ${next.startDate} visit. The yard may need mowing/trimming when you arrive.`,
  });
}
