import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { clock, propertyTimeZone, todayISO } from "../src/lib/http.js";

const realNow = clock.now;
afterEach(() => {
  clock.now = realNow;
  delete process.env.PROPERTY_TZ;
});

test("todayISO uses the property time zone, not UTC", () => {
  // 2026-12-20 20:30 US Eastern = 2026-12-21 01:30 UTC.
  const evening = new Date("2026-12-21T01:30:00Z");
  assert.equal(todayISO(evening, "America/New_York"), "2026-12-20");
  assert.equal(todayISO(evening, "UTC"), "2026-12-21");
  assert.equal(todayISO(evening, "America/Los_Angeles"), "2026-12-20");
});

test("todayISO defaults to America/New_York and honours PROPERTY_TZ", () => {
  clock.now = () => new Date("2026-07-04T03:00:00Z"); // 23:00 EDT on 07-03
  assert.equal(todayISO(), "2026-07-03");
  process.env.PROPERTY_TZ = "Europe/Berlin";
  assert.equal(todayISO(), "2026-07-04");
});

test("an invalid PROPERTY_TZ falls back to the default instead of throwing", () => {
  process.env.PROPERTY_TZ = "Not/AZone";
  assert.equal(propertyTimeZone(), "America/New_York");
});

test("todayISO pads single-digit months and days", () => {
  assert.equal(todayISO(new Date("2027-01-05T12:00:00Z"), "UTC"), "2027-01-05");
});
