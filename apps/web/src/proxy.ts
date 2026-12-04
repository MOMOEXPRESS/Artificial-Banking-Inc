import { NextRequest, NextResponse } from "next/server";

const LEGACY_HOSTS = new Set([
  "artificialbanking.app",
  "www.artificialbanking.app",
  "artificial-banking-inc-web.vercel.app",
  "artificial-banking-inc-web-momoexpress-projects.vercel.app",
  "artificial-banking-inc-web-git-main-momoexpress-projects.vercel.app",
]);

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  // Next's Node server can normalize nextUrl to its internal hostname. Route
  // on the incoming Host instead, against an exact allowlist (never forwarded
  // host headers); the destination below is fixed, not caller controlled.
  const hostname = (request.headers.get("host") ?? request.nextUrl.host)
    .toLowerCase()
    .split(":")[0];
  const deploymentHost = process.env.VERCEL_URL ?? "";
  const productionDeployment =
    process.env.VERCEL_ENV === "production" &&
    /^artificial-banking-inc-[a-z0-9]+-momoexpress-projects\.vercel\.app$/.test(deploymentHost) &&
    hostname === deploymentHost;
  if (!LEGACY_HOSTS.has(hostname) && !productionDeployment) return NextResponse.next();
  // Never move a mutation, webhook, API response or identity exchange between
  // origins. This also keeps tabs opened before the migration usable.
  if (
    !["GET", "HEAD"].includes(request.method) ||
    /^\/(?:api|abi-api|auth|_next|\.well-known)(?:\/|$)/.test(pathname) ||
    /\.[^/]+$/.test(pathname)
  )
    return NextResponse.next();

  const accountPage = /^\/(?:console|seller|partners|approvals)(?:\/|$)/.test(pathname);
  const existingSession = request.cookies
    .getAll()
    .some(
      (cookie) =>
        !!cookie.value &&
        (["abi_session", "abi_partner_session", "abi_auth_destination"].includes(cookie.name) ||
          /^sb-.+-auth-token(?:\.\d+)?$/.test(cookie.name)),
    );
  // Cookie presence only preserves routing; every page/API still authenticates
  // normally. Sessions cannot safely be copied between unrelated domains.
  if (accountPage && existingSession) return NextResponse.next();

  const destination = request.nextUrl.clone();
  destination.protocol = "https:";
  destination.host = "marketle.online";
  destination.port = "";
  const response = NextResponse.redirect(destination, 307);
  // Keep the initial rollout reversible and never cache a cookie-dependent
  // redirect. Path, query parameters and invitation tokens are unchanged.
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export const config = {
  matcher: ["/((?!api(?:/|$)|abi-api(?:/|$)|auth(?:/|$)|_next(?:/|$)|.*\\.[^/]+$).*)"],
};
