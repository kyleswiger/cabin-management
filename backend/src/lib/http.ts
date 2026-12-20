import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from "aws-lambda";

export class ApiError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}

export function json(statusCode: number, body: unknown): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export function parseBody<T = Record<string, unknown>>(event: APIGatewayProxyEventV2WithJWTAuthorizer): T {
  if (!event.body) throw new ApiError(400, "Request body required");
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
    return JSON.parse(raw) as T;
  } catch {
    throw new ApiError(400, "Invalid JSON body");
  }
}

export interface Caller {
  sub: string;
  email: string;
  name: string;
  isAdmin: boolean;
}

export function getCaller(event: APIGatewayProxyEventV2WithJWTAuthorizer): Caller {
  const claims = event.requestContext.authorizer?.jwt?.claims ?? {};
  const sub = String(claims.sub ?? "");
  if (!sub) throw new ApiError(401, "Unauthenticated");
  return {
    sub,
    email: String(claims.email ?? ""),
    name: String(claims.name ?? claims.email ?? ""),
    isAdmin: parseGroups(claims["cognito:groups"]).includes("admin"),
  };
}

/**
 * Normalise the `cognito:groups` claim into a list of group names.
 *
 * The HTTP API JWT authorizer flattens array claims into a string like `[admin family]`
 * (space separated, bracketed); other paths (REST authorizers, tests, a future authorizer
 * change) can deliver a real array, a JSON array string, or a comma separated list. Admin
 * checks must be an exact entry match: a substring test would grant admin to any group whose
 * name merely contains "admin" (e.g. "not-admin").
 */
export function parseGroups(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw.map((g) => String(g).trim()).filter(Boolean);
  let s = String(raw).trim();
  if (s.startsWith("[") && s.endsWith("]")) {
    try {
      const parsed: unknown = JSON.parse(s);
      if (Array.isArray(parsed)) return parsed.map((g) => String(g).trim()).filter(Boolean);
    } catch {
      // Not JSON: the authorizer's "[a b]" form. Fall through and split it.
    }
    s = s.slice(1, -1);
  }
  return s
    .split(/[\s,]+/)
    .map((g) => g.replace(/^["']|["']$/g, "").trim())
    .filter(Boolean);
}

/** YYYY-MM-DD validation */
export function assertDate(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || isNaN(Date.parse(value))) {
    throw new ApiError(400, `${field} must be a YYYY-MM-DD date`);
  }
  return value;
}

/**
 * Wall clock, behind an object so tests can pin "now" instead of depending on when they run.
 * Production code never reassigns it.
 */
export const clock = { now: (): Date => new Date() };

export const DEFAULT_PROPERTY_TZ = "America/New_York";
let warnedBadTz = false;

/**
 * The property's IANA time zone (env `PROPERTY_TZ`). Every date in the app is a property-local
 * calendar day, so "today" must be computed there: in UTC it rolls over at ~7-8pm US Eastern,
 * which rejected same-day bookings in the evening and shifted reminder day-gaps by one.
 * An unknown zone falls back to the default rather than 500ing every date-dependent request.
 */
export function propertyTimeZone(): string {
  const tz = process.env.PROPERTY_TZ?.trim();
  if (!tz) return DEFAULT_PROPERTY_TZ;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    if (!warnedBadTz) console.error(`Invalid PROPERTY_TZ "${tz}"; using ${DEFAULT_PROPERTY_TZ}`);
    warnedBadTz = true;
    return DEFAULT_PROPERTY_TZ;
  }
}

/** YYYY-MM-DD calendar date of `now` in the property's time zone. */
export function todayISO(now: Date = clock.now(), timeZone: string = propertyTimeZone()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function daysBetween(fromISO: string, toISO: string): number {
  return Math.round((Date.parse(toISO) - Date.parse(fromISO)) / 86_400_000);
}
