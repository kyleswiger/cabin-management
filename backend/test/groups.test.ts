import { test } from "node:test";
import assert from "node:assert/strict";
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from "aws-lambda";
import { getCaller, parseGroups } from "../src/lib/http.js";

test("parseGroups handles every claim shape", () => {
  assert.deepEqual(parseGroups(undefined), []);
  assert.deepEqual(parseGroups(""), []);
  assert.deepEqual(parseGroups("[]"), []);
  assert.deepEqual(parseGroups("admin"), ["admin"]);
  assert.deepEqual(parseGroups("[admin family]"), ["admin", "family"]); // HTTP API JWT authorizer
  assert.deepEqual(parseGroups('["admin","family"]'), ["admin", "family"]);
  assert.deepEqual(parseGroups("admin, family"), ["admin", "family"]);
  assert.deepEqual(parseGroups(["admin", "family"]), ["admin", "family"]);
});

function eventWithGroups(groups: unknown): APIGatewayProxyEventV2WithJWTAuthorizer {
  return {
    requestContext: { authorizer: { jwt: { claims: { sub: "u1", email: "a@b.c", "cognito:groups": groups }, scopes: [] } } },
  } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
}

test("getCaller requires an exact admin group", () => {
  assert.equal(getCaller(eventWithGroups("[admin]")).isAdmin, true);
  assert.equal(getCaller(eventWithGroups("[family admin]")).isAdmin, true);
  assert.equal(getCaller(eventWithGroups(["admin"])).isAdmin, true);
  assert.equal(getCaller(eventWithGroups("[not-admin]")).isAdmin, false);
  assert.equal(getCaller(eventWithGroups("[administrators]")).isAdmin, false);
  assert.equal(getCaller(eventWithGroups("[sysadmin family]")).isAdmin, false);
  assert.equal(getCaller(eventWithGroups(undefined)).isAdmin, false);
});
