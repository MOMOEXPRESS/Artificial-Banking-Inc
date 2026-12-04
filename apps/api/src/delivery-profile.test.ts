import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { AddressInfo } from "node:net";
const dir = mkdtempSync(join(tmpdir(), "abi-delivery-"));
process.env.POLICYVAULT_DB = join(dir, "test.db");
process.env.ABI_KEY_PEPPER = "test-pepper";
process.env.ABI_NO_LISTEN = "1";
process.env.POLICYVAULT_MOCK_TRANSFER = "1";
const { app } = await import("./index.js");
const { commerceDatabase } = await import("./store.js");
const delivery = await import("./delivery-profile.js");
let server: ReturnType<typeof app.listen>,
  base = "";
const originalFetch = globalThis.fetch;
let providerCalls = 0,
  mapboxCalls = 0;
globalThis.fetch = (async (input, init) => {
  const url = String(input);
  if (url.startsWith("https://verify.twilio.com/")) {
    providerCalls++;
    const f = new URLSearchParams(String(init?.body));
    return new Response(
      JSON.stringify(
        url.endsWith("VerificationCheck")
          ? { status: f.get("Code") === "123456" ? "approved" : "pending" }
          : { sid: "VE" + "a".repeat(32), status: "pending" },
      ),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (url.startsWith("https://api.mapbox.com/")) {
    mapboxCalls++;
    const u = new URL(url);
    assert.equal(u.searchParams.get("permanent"), "true");
    assert.equal(u.searchParams.get("country"), "FR");
    return new Response(
      JSON.stringify({
        features: [
          {
            properties: {
              mapbox_id: "address1",
              name: "1 Rue Exemple",
              full_address: "1 Rue Exemple, Paris, France",
              context: {
                place: { name: "Paris" },
                postcode: { name: "75001" },
                region: { name: "Île-de-France" },
                country: { country_code: "fr" },
              },
            },
          },
        ],
      }),
      { status: 200 },
    );
  }
  return originalFetch(input, init);
}) as typeof fetch;
before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  globalThis.fetch = originalFetch;
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});
type Session = { cookie: string; csrf: string; id: string; org: string };
async function call(path: string, session?: Session, method = "GET", body?: unknown, csrf = true) {
  return fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(session
        ? { cookie: session.cookie, ...(csrf ? { "x-abi-csrf": session.csrf } : {}) }
        : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function signup(n: string): Promise<Session> {
  const r = await call("/v1/auth/signup", undefined, "POST", {
    email: `${n}@example.com`,
    name: "Alex Morgan",
    password: "correct-horse-battery",
    orgName: "Test",
  });
  assert.equal(r.status, 201);
  let cookies = r.headers.getSetCookie().map((s) => s.split(";")[0]);
  const data = (await r.json()) as any;
  if (data.devVerificationToken) {
    const verified = await call("/v1/auth/email/verify", undefined, "POST", {
      token: data.devVerificationToken,
    });
    cookies = verified.headers.getSetCookie().map((s) => s.split(";")[0]);
  }
  const csrf = decodeURIComponent(cookies.find((c) => c.startsWith("abi_csrf="))!.split("=")[1]);
  const session = { cookie: cookies.join("; "), csrf, id: "", org: "" };
  const me = (await (await call("/v1/auth/me", session)).json()) as any;
  return { ...session, id: me.user.id, org: me.orgs[0].id };
}
const details = {
  firstName: "Alex",
  lastName: "Morgan",
  phone: "+33612345678",
  line1: "1 Rue Exemple",
  line2: "Appartement 2",
  city: "Paris",
  region: "Île-de-France",
  postalCode: "75001",
  country: "FR",
};
test("delivery profile is session/CSRF protected, personal, durable and validates input", async () => {
  const a = await signup("delivery-a"),
    b = await signup("delivery-b");
  assert.equal((await call("/v1/auth/delivery")).status, 401);
  assert.equal((await call("/v1/auth/delivery", a, "PUT", details, false)).status, 403);
  assert.equal(
    (await call("/v1/auth/delivery", a, "PUT", { ...details, country: "ZZ" })).status,
    400,
  );
  assert.equal(
    (await call("/v1/auth/delivery", a, "PUT", { ...details, phone: "123" })).status,
    400,
  );
  const saved = (await (await call("/v1/auth/delivery", a, "PUT", details)).json()) as any;
  assert.equal(saved.complete, false);
  assert.deepEqual(saved.missing, ["phoneVerification"]);
  assert.deepEqual(delivery.getDelivery(a.id).details, details);
  assert.equal(delivery.getDelivery(b.id).details.line1, "");
  assert.equal(delivery.verifiedDeliveryMatches(a.org, delivery.shippingDetails(details)), false);
  delete process.env.TWILIO_ACCOUNT_SID;
  delete process.env.TWILIO_AUTH_TOKEN;
  delete process.env.TWILIO_VERIFY_SERVICE_SID;
  const before = providerCalls;
  assert.equal((await call("/v1/auth/delivery/phone/send", a, "POST")).status, 503);
  assert.equal(providerCalls, before);
  process.env.TWILIO_ACCOUNT_SID = "AC" + "b".repeat(32);
  process.env.TWILIO_AUTH_TOKEN = "test-only";
  process.env.TWILIO_VERIFY_SERVICE_SID = "VA" + "c".repeat(32);
  assert.equal((await call("/v1/auth/delivery/phone/send", a, "POST")).status, 200);
  assert.equal((await call("/v1/auth/delivery/phone/send", a, "POST")).status, 429);
  assert.equal(
    (await call("/v1/auth/delivery/phone/check", b, "POST", { code: "123456" })).status,
    400,
  );
  assert.equal(
    (await call("/v1/auth/delivery/phone/check", a, "POST", { code: "000000" })).status,
    400,
  );
  const approved = (await (
    await call("/v1/auth/delivery/phone/check", a, "POST", { code: "123456" })
  ).json()) as any;
  assert.equal(approved.complete, true);
  assert.equal(approved.phoneVerified, true);
  assert.equal(delivery.verifiedDeliveryMatches(a.org, delivery.shippingDetails(details)), true);
  assert.equal(delivery.verifiedDeliveryMatches(b.org, delivery.shippingDetails(details)), false);
  assert.equal(
    (await call("/v1/auth/delivery/phone/check", a, "POST", { code: "123456" })).status,
    400,
  );
  await call("/v1/auth/delivery", a, "PUT", { ...details, line2: "Apartment 3" });
  assert.equal(delivery.getDelivery(a.id).phoneVerified, true);
  await call("/v1/auth/delivery", a, "PUT", { ...details, phone: "+33612345679" });
  assert.equal(delivery.getDelivery(a.id).phoneVerified, false);
  assert.equal(delivery.verifiedDeliveryMatches(a.org, delivery.shippingDetails(details)), false);
  assert.equal(
    (await call("/v1/auth/delivery/phone/check", a, "POST", { code: "123456" })).status,
    400,
  );
});
test("verification expires, enforces attempt limits and never trusts a client verification flag", async () => {
  const a = await signup("delivery-limits");
  await call("/v1/auth/delivery", a, "PUT", {
    ...details,
    phone: "+33612345670",
    phoneVerified: true,
  });
  assert.equal(delivery.getDelivery(a.id).phoneVerified, false);
  await call("/v1/auth/delivery/phone/send", a, "POST");
  commerceDatabase()
    .prepare("UPDATE delivery_phone_challenges SET created_at=? WHERE user_id=?")
    .run(Date.now() - 610000, a.id);
  assert.equal(
    (await call("/v1/auth/delivery/phone/check", a, "POST", { code: "123456" })).status,
    400,
  );
  await call("/v1/auth/delivery/phone/send", a, "POST");
  for (let i = 0; i < 5; i++)
    assert.equal(
      (await call("/v1/auth/delivery/phone/check", a, "POST", { code: "000000" })).status,
      400,
    );
  const before = providerCalls;
  assert.equal(
    (await call("/v1/auth/delivery/phone/check", a, "POST", { code: "123456" })).status,
    400,
  );
  assert.equal(providerCalls, before);
});
test("address search is authenticated and uses a real permanent-storage-compatible adapter", async () => {
  const a = await signup("delivery-address");
  delete process.env.MAPBOX_ACCESS_TOKEN;
  assert.equal(
    (
      await call("/v1/auth/delivery/address-suggestions", a, "POST", {
        q: "example",
        country: "FR",
      })
    ).status,
    503,
  );
  process.env.MAPBOX_ACCESS_TOKEN = "test-only";
  assert.equal(
    (
      await call("/v1/auth/delivery/address-suggestions", undefined, "POST", {
        q: "example",
        country: "FR",
      })
    ).status,
    401,
  );
  const r = (await (
    await call("/v1/auth/delivery/address-suggestions", a, "POST", { q: "example", country: "FR" })
  ).json()) as any;
  assert.equal(r.suggestions[0].country, "FR");
  assert.equal(r.suggestions[0].postalCode, "75001");
  assert.equal(mapboxCalls, 1);
});
test("country-aware completion requires state for US but permits countries without postal codes", () => {
  assert.deepEqual(delivery.deliveryMissing({ ...details, country: "US", region: "" }, true), [
    "region",
  ]);
  assert.deepEqual(
    delivery.deliveryMissing({ ...details, country: "CG", postalCode: "" }, true),
    [],
  );
  assert.deepEqual(delivery.deliveryMissing({ ...details, country: "FR", postalCode: "" }, true), [
    "postalCode",
  ]);
});
