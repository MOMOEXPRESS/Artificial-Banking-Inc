import { test } from "node:test";
import assert from "node:assert/strict";
import { NextResponse } from "next/server";
import { identityResponseHeaders } from "./identity-cookies";
test("social sign-in keeps ABI sessions while clearing completion cookies and refreshing identity", () => {
  const upstream = new Headers();
  upstream.append(
    "set-cookie",
    "abi_session=verified-session; HttpOnly; Secure; SameSite=Lax; Path=/; Domain=api.example.invalid",
  );
  upstream.append("set-cookie", "abi_csrf=csrf-token; Secure; SameSite=Lax; Path=/");
  const response = NextResponse.json({ ok: true }, { headers: identityResponseHeaders(upstream) });
  response.cookies.delete("abi_identity_csrf");
  response.cookies.delete("abi_auth_destination");
  response.cookies.set("sb-project-auth-token", "verified-provider-session", {
    httpOnly: true,
    secure: true,
    path: "/",
  });
  assert.equal(response.cookies.get("abi_session")?.value, "verified-session");
  assert.equal(response.cookies.get("abi_csrf")?.value, "csrf-token");
  assert.equal(response.cookies.get("sb-project-auth-token")?.value, "verified-provider-session");
  const session = response.headers.getSetCookie().find((c) => c.startsWith("abi_session="))!;
  assert.match(session, /HttpOnly/i);
  assert.match(session, /Secure/i);
  assert.match(session, /SameSite=Lax/i);
  assert(!/Domain=/i.test(session));
});
