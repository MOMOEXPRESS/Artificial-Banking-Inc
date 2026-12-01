/** Initialize response cookies before Next's cookie mutations serialize them. */
export function identityResponseHeaders(upstream: Headers) {
  const headers = new Headers({ "cache-control": "no-store" });
  for (const cookie of upstream.getSetCookie())
    headers.append("set-cookie", cookie.replace(/;\s*Domain=[^;]*/gi, ""));
  return headers;
}
