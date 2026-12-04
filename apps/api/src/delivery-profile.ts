import { deliveryCountryCodes, deliveryNoPostalCode } from "@policyvault/common";
import { z } from "zod";
import { commerceDatabase } from "./store.js";
import { randomUUID } from "node:crypto";

// Human-owned delivery data is deliberately separate from organization KYC.
export const deliverySchema = z.object({
  firstName: z.string().trim().max(80),
  lastName: z.string().trim().max(80),
  phone: z
    .string()
    .trim()
    .max(16)
    .refine(
      (v) => !v || /^\+[1-9]\d{7,14}$/.test(v),
      "Use an international phone number, for example +33612345678.",
    ),
  line1: z.string().trim().max(100),
  line2: z.string().trim().max(100),
  city: z.string().trim().max(100),
  region: z.string().trim().max(100),
  postalCode: z.string().trim().max(20),
  country: z
    .string()
    .refine((v) => !v || deliveryCountryCodes.includes(v), "Choose a valid country."),
});
export type DeliveryDetails = z.infer<typeof deliverySchema>;
const empty: DeliveryDetails = {
  firstName: "",
  lastName: "",
  phone: "",
  line1: "",
  line2: "",
  city: "",
  region: "",
  postalCode: "",
  country: "",
};
export function deliveryMissing(d: DeliveryDetails, verified: boolean): string[] {
  const missing = (["firstName", "lastName", "phone", "line1", "city", "country"] as const).filter(
    (k) => !d[k],
  ) as string[];
  if (d.country && !deliveryNoPostalCode.has(d.country) && !d.postalCode)
    missing.push("postalCode");
  if (["US", "CA", "AU"].includes(d.country) && !d.region) missing.push("region");
  if (d.phone && !verified) missing.push("phoneVerification");
  return missing;
}
function db() {
  return commerceDatabase();
}
export function getDelivery(userId: string) {
  const r = db().prepare("SELECT * FROM delivery_profiles WHERE user_id=?").get(userId) as
    { details_json: string; verified_phone: string | null } | undefined;
  const details: DeliveryDetails = r ? JSON.parse(r.details_json) : { ...empty };
  const phoneVerified = Boolean(details.phone && r?.verified_phone === details.phone);
  const missing = deliveryMissing(details, phoneVerified);
  return { details, phoneVerified, complete: missing.length === 0, missing };
}
export function saveDelivery(userId: string, input: unknown) {
  const d = deliverySchema.parse(input);
  db()
    .prepare(
      "INSERT INTO delivery_profiles(user_id,details_json,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET details_json=excluded.details_json, verified_phone=CASE WHEN json_extract(delivery_profiles.details_json,'$.phone')=json_extract(excluded.details_json,'$.phone') THEN verified_phone ELSE NULL END, updated_at=excluded.updated_at",
    )
    .run(userId, JSON.stringify(d), Date.now());
  return getDelivery(userId);
}
export function shippingDetails(d: DeliveryDetails) {
  return {
    name: `${d.firstName} ${d.lastName}`.trim(),
    line1: d.line1,
    line2: d.line2,
    city: d.city,
    region: d.region,
    postalCode: d.postalCode,
    country: d.country,
    phone: d.phone,
  };
}
export function verifiedDeliveryMatches(orgId: string, address: unknown): boolean {
  if (!address || typeof address !== "object") return false;
  const rows = db()
    .prepare(
      "SELECT d.user_id FROM delivery_profiles d JOIN memberships m ON m.user_id=d.user_id WHERE m.org_id=? AND m.revoked_at IS NULL",
    )
    .all(orgId) as { user_id: string }[];
  return rows.some((r) => {
    const p = getDelivery(r.user_id);
    if (!p.complete) return false;
    const expected = shippingDetails(p.details),
      actual = address as Record<string, unknown>;
    return Object.entries(expected).every(([k, v]) => String(actual[k] ?? "").trim() === v);
  });
}
export class DeliveryError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export function smsReady() {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
    process.env.TWILIO_AUTH_TOKEN &&
    process.env.TWILIO_VERIFY_SERVICE_SID,
  );
}
async function verifyApi(path: string, fields: Record<string, string>) {
  if (!smsReady())
    throw new DeliveryError(
      503,
      "SMS verification is not available yet. You can save your details and verify your phone later.",
    );
  let res: Response;
  try {
    res = await fetch(
      `https://verify.twilio.com/v2/Services/${encodeURIComponent(process.env.TWILIO_VERIFY_SERVICE_SID!)}/${path}`,
      {
        method: "POST",
        headers: {
          authorization: `Basic ${Buffer.from(`${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`).toString("base64")}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(fields),
        signal: AbortSignal.timeout(10000),
      },
    );
  } catch {
    throw new DeliveryError(
      502,
      "The verification service did not respond. Wait a minute before trying again.",
    );
  }
  if (!res.ok)
    throw new DeliveryError(
      res.status === 429 ? 429 : 502,
      "Verification could not be completed. Check your number or code and try again later.",
    );
  return res.json() as Promise<{ sid: string; status: string }>;
}
export async function sendPhoneCode(userId: string) {
  if (!smsReady())
    throw new DeliveryError(
      503,
      "SMS verification is not available yet. You can save your details and verify your phone later.",
    );
  const p = getDelivery(userId),
    phone = p.details.phone,
    now = Date.now();
  if (!phone) throw new DeliveryError(400, "Save an international phone number first.");
  if (p.phoneVerified) return { verified: true };
  const limits = db()
    .prepare(
      "SELECT COUNT(*) AS n, MAX(created_at) AS latest FROM delivery_phone_challenges WHERE (user_id=? OR phone=?) AND created_at>?",
    )
    .get(userId, phone, now - 3600000) as { n: number; latest: number | null };
  if (Number(limits.n) >= 5 || now - Number(limits.latest ?? 0) < 60000)
    throw new DeliveryError(
      429,
      "Please wait before requesting another code. You can request up to five per hour.",
    );
  db()
    .prepare("DELETE FROM delivery_phone_challenges WHERE created_at<?")
    .run(now - 86400000);
  const id = randomUUID();
  db()
    .prepare(
      "INSERT INTO delivery_phone_challenges(id,user_id,phone,created_at,attempts) VALUES(?,?,?,?,0)",
    )
    .run(id, userId, phone, now);
  const r = await verifyApi("Verifications", { To: phone, Channel: "sms" });
  if (r.status !== "pending" || !/^VE[0-9a-f]{32}$/i.test(r.sid))
    throw new DeliveryError(
      502,
      "The SMS provider did not confirm that a code was sent. Try again later.",
    );
  db().prepare("UPDATE delivery_phone_challenges SET provider_sid=? WHERE id=?").run(r.sid, id);
  return { sent: true, retryAfter: 60 };
}
export async function checkPhoneCode(userId: string, code: string) {
  if (!/^\d{4,10}$/.test(code))
    throw new DeliveryError(400, "Enter the code from your text message.");
  const p = getDelivery(userId),
    now = Date.now();
  const challenge = db()
    .prepare(
      "SELECT * FROM delivery_phone_challenges WHERE user_id=? AND phone=? ORDER BY created_at DESC LIMIT 1",
    )
    .get(userId, p.details.phone) as
    | {
        id: string;
        phone: string;
        provider_sid: string | null;
        consumed_at: number | null;
        created_at: number;
        attempts: number;
      }
    | undefined;
  if (
    !challenge?.provider_sid ||
    challenge.consumed_at ||
    challenge.created_at < now - 600000 ||
    challenge.attempts >= 5
  )
    throw new DeliveryError(
      400,
      "This code has expired or reached its attempt limit. Request a new code.",
    );
  db()
    .prepare("UPDATE delivery_phone_challenges SET attempts=attempts+1 WHERE id=?")
    .run(challenge.id);
  const r = await verifyApi("VerificationCheck", {
    VerificationSid: challenge.provider_sid,
    Code: code,
  });
  if (r.status !== "approved") throw new DeliveryError(400, "That code is not correct. Try again.");
  // Bind approval to the current saved phone; changing the number invalidates it.
  const latest = db()
    .prepare(
      "SELECT id FROM delivery_phone_challenges WHERE user_id=? ORDER BY created_at DESC LIMIT 1",
    )
    .get(userId) as { id: string } | undefined;
  if (latest?.id !== challenge.id || getDelivery(userId).details.phone !== challenge.phone)
    throw new DeliveryError(409, "Your phone number changed. Request a new code.");
  db()
    .prepare("UPDATE delivery_profiles SET verified_phone=? WHERE user_id=?")
    .run(challenge.phone, userId);
  db()
    .prepare("UPDATE delivery_phone_challenges SET consumed_at=? WHERE user_id=? AND phone=?")
    .run(now, userId, challenge.phone);
  return getDelivery(userId);
}
