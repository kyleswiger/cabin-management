import { ddb, GetCommand, PutCommand, TABLE, queryType } from "./db.js";
import { ApiError, clock, type Caller } from "./http.js";

export interface Profile {
  id: string;
  name: string;
  email: string;
  phone?: string | null;
  role: "admin" | "member";
  /**
   * Explicit opt-in to carrier-regulated SMS, captured by an unchecked-by-default box on the
   * profile page. `sendSms()` refuses to send without it. `smsConsentAt` is the audit trail —
   * carriers can ask when a given number consented, and "we don't record that" is not an answer.
   * Absent on profiles created before consent capture existed, which reads as no consent.
   */
  smsConsent?: boolean;
  smsConsentAt?: string | null;
  /**
   * Opt-out for notification email. Defaults to on: members are invited by an admin at an address
   * they gave, so transactional mail is expected. Unlike SMS this is not carrier-gated.
   */
  emailOptIn?: boolean;
}

export async function getProfile(sub: string): Promise<Profile | null> {
  const res = await ddb.send(new GetCommand({ TableName: TABLE, Key: { PK: `USER#${sub}`, SK: "PROFILE" } }));
  return (res.Item as Profile) ?? null;
}

export async function putProfile(p: Profile): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: `USER#${p.id}`,
        SK: "PROFILE",
        GSI1PK: "USER",
        GSI1SK: p.name.toLowerCase(),
        ...p,
      },
    })
  );
}

export async function listProfiles(): Promise<Profile[]> {
  return queryType<Profile>("USER");
}

/**
 * How long a removal tombstone blocks profile re-creation. Removing a member deletes the Cognito
 * user, which kills their refresh token, but an already-issued ID token stays valid until it
 * expires (60 minutes, infra/cognito.tf). A few hours comfortably outlives that.
 */
export const REMOVAL_TOMBSTONE_SECONDS = 6 * 60 * 60;

/**
 * Record that a member was explicitly removed, so `ensureProfile()` does not silently recreate
 * their profile from a still-valid token. Lives beside the profile (`USER#<sub>` / `REMOVED`)
 * with no GSI1 keys, so it never shows up in user listings. `expiresAt` is epoch seconds: the
 * table has no TTL configured, so it is checked by timestamp here; enabling DynamoDB TTL on
 * `expiresAt` would let the items clean themselves up.
 */
export async function putRemovalTombstone(sub: string): Promise<void> {
  const now = clock.now();
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: `USER#${sub}`,
        SK: "REMOVED",
        removedAt: now.toISOString(),
        expiresAt: Math.floor(now.getTime() / 1000) + REMOVAL_TOMBSTONE_SECONDS,
      },
    })
  );
}

async function isRecentlyRemoved(sub: string): Promise<boolean> {
  const res = await ddb.send(new GetCommand({ TableName: TABLE, Key: { PK: `USER#${sub}`, SK: "REMOVED" } }));
  const expiresAt = Number(res.Item?.expiresAt ?? 0);
  return expiresAt * 1000 > clock.now().getTime();
}

/**
 * Get profile, creating a bare one from token claims on first login — unless the member was
 * just removed by an admin, in which case their leftover token must not resurrect them.
 */
export async function ensureProfile(caller: Caller): Promise<Profile> {
  const existing = await getProfile(caller.sub);
  if (existing) return existing;
  if (await isRecentlyRemoved(caller.sub)) throw new ApiError(403, "This account has been removed");
  const profile: Profile = {
    id: caller.sub,
    name: caller.name || caller.email,
    email: caller.email,
    phone: null,
    role: caller.isAdmin ? "admin" : "member",
    smsConsent: false,
    smsConsentAt: null,
    emailOptIn: true,
  };
  await putProfile(profile);
  return profile;
}
