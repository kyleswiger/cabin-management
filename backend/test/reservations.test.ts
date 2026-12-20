import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { hooks, install, items, reset } from "./fake-ddb.js";
import { clock, ApiError, type Caller } from "../src/lib/http.js";
import {
  cancelReservation,
  createReservation,
  listReservations,
  nightsOf,
  updateReservation,
  type Reservation,
} from "../src/api/routes/reservations.js";

install();

const alice: Caller = { sub: "alice", email: "alice@example.com", name: "Alice", isAdmin: false };
const bob: Caller = { sub: "bob", email: "bob@example.com", name: "Bob", isAdmin: false };

const locks = () =>
  [...items.values()]
    .filter((i) => String(i.PK).startsWith("RESLOCK#"))
    .map((i) => `${i.night}:${i.reservationId}`)
    .sort();
const is409 = (e: unknown) => e instanceof ApiError && e.statusCode === 409;

beforeEach(() => {
  reset();
  hooks.beforeTransact = undefined;
  // 20:30 US Eastern on 2026-12-20, already 2026-12-21 in UTC.
  clock.now = () => new Date("2026-12-21T01:30:00Z");
});

test("nightsOf is half-open", () => {
  assert.deepEqual(nightsOf("2026-12-30", "2027-01-02"), ["2026-12-30", "2026-12-31", "2027-01-01"]);
  assert.deepEqual(nightsOf("2027-03-13", "2027-03-15"), ["2027-03-13", "2027-03-14"]); // spans DST
});

test("same-day booking is allowed in the evening (property time zone)", async () => {
  const r = await createReservation(alice, { startDate: "2026-12-20", endDate: "2026-12-22" });
  assert.equal(r.startDate, "2026-12-20");
  await assert.rejects(
    createReservation(alice, { startDate: "2026-12-19", endDate: "2026-12-20" }),
    (e: unknown) => e instanceof ApiError && e.statusCode === 400
  );
});

test("create writes one lock per night; same-day turnover shares none", async () => {
  const a = await createReservation(alice, { startDate: "2027-01-01", endDate: "2027-01-03" });
  const b = await createReservation(bob, { startDate: "2027-01-03", endDate: "2027-01-04" });
  assert.deepEqual(locks(), [`2027-01-01:${a.id}`, `2027-01-02:${a.id}`, `2027-01-03:${b.id}`]);
});

test("a concurrent booking that passed the overlap check still loses on the lock", async () => {
  // Bob's overlapping booking commits between Alice's overlap check and her write.
  hooks.beforeTransact = () => {
    items.set("RES#bob-res|META", {
      PK: "RES#bob-res", SK: "META", GSI1PK: "RESERVATION", GSI1SK: "2027-01-02",
      id: "bob-res", startDate: "2027-01-02", endDate: "2027-01-05", createdBy: "bob", createdByName: "Bob",
      attendees: "", notes: "", status: "active", createdAt: "x",
    });
    items.set("RESLOCK#2027-01-02|LOCK", { PK: "RESLOCK#2027-01-02", SK: "LOCK", reservationId: "bob-res", night: "2027-01-02", lockToken: "t" });
  };
  await assert.rejects(createReservation(alice, { startDate: "2027-01-01", endDate: "2027-01-03" }), (e: unknown) => {
    return is409(e) && /Bob's reservation/.test((e as Error).message);
  });
  const active = await listReservations();
  assert.deepEqual(active.map((r) => r.id), ["bob-res"]);
  assert.deepEqual(locks(), ["2027-01-02:bob-res"]);
});

test("cancel releases locks so the dates can be rebooked", async () => {
  const a = await createReservation(alice, { startDate: "2027-01-01", endDate: "2027-01-03" });
  await cancelReservation(alice, a.id);
  assert.deepEqual(locks(), []);
  await createReservation(bob, { startDate: "2027-01-01", endDate: "2027-01-03" });
});

test("a stale lock left by a cancelled reservation is reclaimed", async () => {
  const a = await createReservation(alice, { startDate: "2027-01-01", endDate: "2027-01-03" });
  // Simulate a cancel whose lock release never ran.
  const res = items.get(`RES#${a.id}|META`)!;
  items.set(`RES#${a.id}|META`, { ...res, status: "cancelled" });
  const b = await createReservation(bob, { startDate: "2027-01-02", endDate: "2027-01-04" });
  assert.deepEqual(locks(), [`2027-01-01:${a.id}`, `2027-01-02:${b.id}`, `2027-01-03:${b.id}`]);
});

test("moving dates re-locks the new nights and frees the old ones", async () => {
  const a = await createReservation(alice, { startDate: "2027-01-01", endDate: "2027-01-03" });
  await updateReservation(alice, a.id, { startDate: "2027-01-02", endDate: "2027-01-05" });
  assert.deepEqual(locks(), [`2027-01-02:${a.id}`, `2027-01-03:${a.id}`, `2027-01-04:${a.id}`]);
  await createReservation(bob, { startDate: "2027-01-01", endDate: "2027-01-02" });
});

test("a legacy reservation without locks still blocks overlaps and gains locks when moved", async () => {
  items.set("RES#legacy|META", {
    PK: "RES#legacy", SK: "META", GSI1PK: "RESERVATION", GSI1SK: "2027-02-01",
    id: "legacy", startDate: "2027-02-01", endDate: "2027-02-03", createdBy: "alice", createdByName: "Alice",
    attendees: "", notes: "", status: "active", createdAt: "x",
  } satisfies Record<string, unknown> & Reservation);
  await assert.rejects(createReservation(bob, { startDate: "2027-02-02", endDate: "2027-02-04" }), is409);
  await updateReservation(alice, "legacy", { endDate: "2027-02-04" });
  assert.deepEqual(locks(), ["2027-02-01:legacy", "2027-02-02:legacy", "2027-02-03:legacy"]);
});

test("editing notes of a reservation cancelled meanwhile does not resurrect it", async () => {
  const a = await createReservation(alice, { startDate: "2027-01-01", endDate: "2027-01-03" });
  // getReservation sees it active, then a cancel lands before the write.
  const realSend = (await import("../src/lib/db.js")).ddb.send;
  let first = true;
  const { ddb } = await import("../src/lib/db.js");
  (ddb as unknown as { send: (c: unknown) => Promise<unknown> }).send = async (c: unknown) => {
    const out = await (realSend as (c: unknown) => Promise<unknown>).call(ddb, c);
    if (first) {
      first = false;
      const res = items.get(`RES#${a.id}|META`)!;
      items.set(`RES#${a.id}|META`, { ...res, status: "cancelled" });
    }
    return out;
  };
  try {
    await assert.rejects(updateReservation(alice, a.id, { notes: "late edit" }), is409);
    assert.equal(items.get(`RES#${a.id}|META`)!.status, "cancelled");
  } finally {
    install();
  }
});

test("stays longer than the transaction limit are rejected", async () => {
  await assert.rejects(
    createReservation(alice, { startDate: "2027-01-01", endDate: "2027-05-01" }),
    (e: unknown) => e instanceof ApiError && e.statusCode === 400
  );
});
