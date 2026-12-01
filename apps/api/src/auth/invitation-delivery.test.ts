import assert from "node:assert/strict";
import { test, before, after, afterEach } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
const dir = mkdtempSync(join(tmpdir(), "abi-invite-delivery-"));
process.env.POLICYVAULT_DB = join(dir, "test.db");
process.env.ABI_KEY_PEPPER = "test-pepper";
process.env.ABI_NO_LISTEN = "1";
process.env.ABI_CHAT_LLM = "0";
process.env.NODE_ENV = "test";
process.env.ABI_EMAIL_TEST_SEND = "1";
process.env.BREVO_API_KEY = "fixture-no-real-key";
process.env.ABI_NOTIFY_EMAIL_FROM = "ABI <verified@example.invalid>";
process.env.ABI_CONSOLE_URL = "https://abi.example.invalid";
const { app } = await import("../index.js");
const { store, commerceDatabase } = await import("../store.js");
const originalFetch = globalThis.fetch;
let base = "",
  server: ReturnType<typeof app.listen>;
const deliveries: { sender: { email: string }; to: { email: string }[]; textContent: string }[] =
  [];
let failed = false;
before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === "https://api.brevo.com/v3/smtp/email") {
      deliveries.push(JSON.parse(String(init?.body)));
      return Response.json(
        failed ? { message: "sender is not valid" } : { messageId: "fixture-provider-receipt" },
        { status: failed ? 400 : 201 },
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;
});
afterEach(() => {
  deliveries.length = 0;
  failed = false;
  process.env.ABI_NOTIFY_EMAIL_FROM = "ABI <verified@example.invalid>";
});
after(() => {
  globalThis.fetch = originalFetch;
  server.close();
  rmSync(dir, { recursive: true, force: true });
});
function identity(role: "owner" | "admin" | "viewer" = "owner") {
  const org = store.createOrg("Invitation test", 0n),
    user = store.createUser({
      name: "Owner",
      email: `${crypto.randomUUID()}@example.invalid`,
      passwordHash: "unused",
    });
  if ("conflict" in user) throw Error("Fixture conflict");
  store.addMembership(user.id, org.id, role);
  commerceDatabase()
    .prepare("UPDATE users SET email_verified_at=? WHERE id=?")
    .run(new Date().toISOString(), user.id);
  const token = crypto.randomUUID();
  store.createUserSession({ userId: user.id, token, ttlMs: 3600000 });
  return {
    org,
    user,
    headers: {
      cookie: `abi_session=${token}; abi_csrf=fixture`,
      "x-abi-csrf": "fixture",
      "content-type": "application/json",
    },
  };
}
async function invite(delivery: string, role = "admin", actor = identity()) {
  const email = `${crypto.randomUUID()}@example.invalid`;
  const r = await fetch(`${base}/v1/auth/orgs/${actor.org.id}/invitations`, {
    method: "POST",
    headers: actor.headers,
    body: JSON.stringify({ email, role, delivery }),
  });
  return {
    r,
    body: (await r.json()) as {
      emailSent: boolean;
      emailStatus: string;
      emailMessageId?: string;
      emailError?: string;
      invitationLink: string;
      invitation: { id: string; role: string };
    },
    email,
    actor,
  };
}
test("combined email and personal link create one invitation and send the same token once", async () => {
  const { r, body, email, actor } = await invite("both");
  assert.equal(r.status, 201);
  assert.equal(body.emailSent, true);
  assert.equal(body.emailStatus, "accepted");
  assert.equal(body.emailMessageId, "fixture-provider-receipt");
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]!.to[0]!.email, email);
  assert.equal(deliveries[0]!.sender.email, "verified@example.invalid");
  assert(deliveries[0]!.textContent.includes(body.invitationLink));
  assert.equal(store.listInvitations(actor.org.id).length, 1);
  assert.equal(body.invitation.role, "admin");
  const token = new URL(body.invitationLink).searchParams.get("invite")!;
  assert.equal(store.findLiveInvitationByToken(token)?.id, body.invitation.id);
});
test("link-only does not contact the email provider", async () => {
  const { r, body } = await invite("link");
  assert.equal(r.status, 201);
  assert.equal(body.emailSent, false);
  assert.equal(body.emailStatus, "not_requested");
  assert(body.invitationLink);
  assert.equal(deliveries.length, 0);
});
test("email-only sends to the exact invited address", async () => {
  const { r, body, email } = await invite("email");
  assert.equal(r.status, 201);
  assert.equal(body.emailSent, true);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]!.to[0]!.email, email);
});
test("delivery failure stays explicit even when a personal link was created", async () => {
  failed = true;
  const { r, body } = await invite("both");
  assert.equal(r.status, 201);
  assert.equal(body.emailSent, false);
  assert.equal(body.emailStatus, "failed");
  assert.match(body.emailError ?? "", /Brevo HTTP 400/);
  assert(body.invitationLink);
  assert.equal(body.emailMessageId, undefined);
});
test("Brevo rejects the Resend-only sender before attempting delivery", async () => {
  process.env.ABI_NOTIFY_EMAIL_FROM = "ABI <onboarding@resend.dev>";
  const { body } = await invite("email");
  assert.equal(body.emailSent, false);
  assert.equal(body.emailStatus, "failed");
  assert.match(body.emailError ?? "", /verified Brevo sender/);
  assert.equal(deliveries.length, 0);
});
test("invalid delivery and unauthorized roles do not send invitations", async () => {
  assert.equal((await invite("none")).r.status, 400);
  assert.equal((await invite("email", "admin", identity("viewer"))).r.status, 403);
  assert.equal((await invite("both", "owner", identity("admin"))).r.status, 403);
  assert.equal(deliveries.length, 0);
});
