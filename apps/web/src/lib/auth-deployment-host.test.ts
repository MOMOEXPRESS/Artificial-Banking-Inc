import assert from "node:assert/strict";
import { test } from "node:test";
import { NextRequest } from "next/server";
import { proxy } from "../proxy";

const oldOrigin = "https://artificial-banking-inc-web.vercel.app";
const currentOrigin = "https://marketle.online";
function request(path: string, method = "GET", cookie?: string, origin = oldOrigin) {
  return new NextRequest(`${origin}${path}`, {
    method,
    headers: cookie ? { cookie } : undefined,
  });
}

test("shared links retain their complete path and query on the new domain", () => {
  const normalized = new NextRequest("http://localhost:3000/console?view=billing", {
    headers: { host: "artificial-banking-inc-web.vercel.app" },
  });
  assert.equal(proxy(normalized).headers.get("location"), currentOrigin + "/console?view=billing");
  for (const path of [
    "/",
    "/console?view=settings&section=team",
    "/console?invite=fixture%2Btoken%2Fvalue&view=settings",
    "/products/rh-amar-pantry?ref=shared&utm_source=email",
    "/console?view=billing&checkout=success&session_id=fixture",
  ]) {
    const response = proxy(request(path));
    assert.equal(response.status, 307);
    assert.equal(response.headers.get("location"), currentOrigin + path);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }
  assert.equal(proxy(request("/about", "HEAD")).headers.get("location"), currentOrigin + "/about");
});

test("API, OAuth, assets and mutations remain on their original host", () => {
  for (const path of [
    "/auth/callback?code=fixture",
    "/auth/complete",
    "/auth/start",
    "/api/identity/complete",
    "/abi-api/v1/auth/me",
    "/abi-api/v1/stripe/webhook",
    "/_next/static/chunk.js",
    "/icon.svg",
    "/.well-known/acme-challenge/fixture",
  ])
    assert.equal(proxy(request(path)).headers.get("location"), null, path);
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
    assert.equal(proxy(request("/console", method)).headers.get("location"), null, method);
});

test("existing account sessions and in-flight identity linking finish on their original host", () => {
  for (const cookie of [
    "abi_session=fixture",
    "abi_partner_session=fixture",
    "abi_auth_destination=console",
    "sb-project-auth-token=fixture",
    "sb-project-auth-token.0=fixture",
  ]) {
    for (const path of ["/console", "/seller/settings", "/approvals", "/partners/login"])
      assert.equal(proxy(request(path, "GET", cookie)).headers.get("location"), null);
    assert.equal(
      proxy(request("/about", "GET", cookie)).headers.get("location"),
      currentOrigin + "/about",
    );
  }
  assert.equal(proxy(request("/console", "GET", "abi_csrf=fixture")).status, 307);
});

test("only known production hosts redirect; the new domain, previews and foreign hosts do not", () => {
  const saved = { environment: process.env.VERCEL_ENV, host: process.env.VERCEL_URL };
  const host = "artificial-banking-inc-fixture123-momoexpress-projects.vercel.app";
  try {
    process.env.VERCEL_ENV = "production";
    process.env.VERCEL_URL = host;
    assert.equal(proxy(request("/about", "GET", undefined, `https://${host}`)).status, 307);
    for (const origin of [currentOrigin, "https://foreign.example", "http://localhost:3000"])
      assert.equal(
        proxy(request("/about", "GET", undefined, origin)).headers.get("location"),
        null,
      );
    process.env.VERCEL_ENV = "preview";
    assert.equal(
      proxy(request("/about", "GET", undefined, `https://${host}`)).headers.get("location"),
      null,
    );
    process.env.VERCEL_ENV = "production";
    process.env.VERCEL_URL = "foreign.example";
    assert.equal(
      proxy(request("/about", "GET", undefined, "https://foreign.example")).headers.get("location"),
      null,
    );
  } finally {
    if (saved.environment === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = saved.environment;
    if (saved.host === undefined) delete process.env.VERCEL_URL;
    else process.env.VERCEL_URL = saved.host;
  }
});

test("the previous custom domain moves shared pages but preserves host-bound flows", () => {
  for (const origin of ["https://artificialbanking.app", "https://www.artificialbanking.app"]) {
    assert.equal(
      proxy(request("/console?view=billing", "GET", undefined, origin)).headers.get("location"),
      currentOrigin + "/console?view=billing",
    );
    assert.equal(
      proxy(request("/console", "GET", "abi_session=fixture", origin)).headers.get("location"),
      null,
    );
    assert.equal(
      proxy(request("/auth/callback?code=fixture", "GET", undefined, origin)).headers.get(
        "location",
      ),
      null,
    );
    assert.equal(
      proxy(request("/abi-api/v1/auth/me", "GET", undefined, origin)).headers.get("location"),
      null,
    );
  }
});
