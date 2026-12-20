import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { CognitoIdentityProviderClient, AdminDeleteUserCommand } from "@aws-sdk/client-cognito-identity-provider";
import { install, items, reset } from "./fake-ddb.js";
import { clock, ApiError, type Caller } from "../src/lib/http.js";
import { ensureProfile, putProfile, getProfile, REMOVAL_TOMBSTONE_SECONDS } from "../src/lib/users.js";
import { removeUser } from "../src/api/routes/users.js";

install();
const cognitoCalls: string[] = [];
mock.method(CognitoIdentityProviderClient.prototype, "send", async (cmd: object) => {
  cognitoCalls.push(cmd instanceof AdminDeleteUserCommand ? "AdminDeleteUserCommand" : "other");
  return {};
});

const admin: Caller = { sub: "admin-1", email: "admin@example.com", name: "Admin", isAdmin: true };
const member: Caller = { sub: "member-1", email: "m@example.com", name: "Member", isAdmin: false };
const t0 = new Date("2026-12-20T12:00:00Z");

beforeEach(() => {
  reset();
  cognitoCalls.length = 0;
  clock.now = () => t0;
});

test("ensureProfile creates a profile on first login", async () => {
  const p = await ensureProfile(member);
  assert.equal(p.id, member.sub);
  assert.equal(p.role, "member");
  assert.ok(await getProfile(member.sub));
});

test("a removed member's leftover token cannot recreate their profile", async () => {
  await ensureProfile(member);
  await removeUser(admin, member.sub);
  assert.deepEqual(cognitoCalls, ["AdminDeleteUserCommand"]);
  assert.equal(await getProfile(member.sub), null);

  await assert.rejects(ensureProfile(member), (e: unknown) => e instanceof ApiError && e.statusCode === 403);
  assert.equal(await getProfile(member.sub), null);
  // The tombstone must not leak into user listings.
  const tomb = items.get(`USER#${member.sub}|REMOVED`);
  assert.ok(tomb);
  assert.equal(tomb.GSI1PK, undefined);
});

test("the tombstone stops blocking once it expires", async () => {
  await putProfile({ id: member.sub, name: "Member", email: member.email, role: "member" });
  await removeUser(admin, member.sub);
  clock.now = () => new Date(t0.getTime() + (REMOVAL_TOMBSTONE_SECONDS + 1) * 1000);
  const p = await ensureProfile(member);
  assert.equal(p.id, member.sub);
});

test("non-admins cannot remove users and nothing is tombstoned", async () => {
  await ensureProfile(member);
  await assert.rejects(removeUser(member, admin.sub), (e: unknown) => e instanceof ApiError && e.statusCode === 403);
  assert.equal(items.has(`USER#${admin.sub}|REMOVED`), false);
});
