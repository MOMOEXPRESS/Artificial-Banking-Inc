import assert from "node:assert/strict";
import { test } from "node:test";
import { accountRoleMutationAllowed as allowed } from "./account-role-policy.js";
import { notificationPreferencesSchema as prefs } from "./notification-preferences.js";
test("account roles separate management from billing, custody and approvals", () => {
  for (const path of [
    "/v1/guardian/billing/checkout",
    "/v1/guardian/treasury/allocate",
    "/v1/guardian/approvals/abc/approve",
    "/v1/guardian/keys",
    "/v1/guardian/workspaces/abc/governance",
    "/v1/guardian/workspaces/abc/recovery",
  ]) {
    assert.equal(allowed("admin", "POST", path), false, path);
    assert.equal(allowed("member", "POST", path), false, path);
  }
  assert.equal(allowed("admin", "PUT", "/v1/guardian/workspaces/abc/card"), true);
  assert.equal(allowed("member", "PUT", "/v1/guardian/workspaces/abc/card"), false);
  assert.equal(allowed("member", "POST", "/v1/guardian/notifications/23/read"), true);
  assert.equal(allowed("viewer", "POST", "/v1/guardian/notifications/23/read"), false);
  assert.equal(allowed("approver", "POST", "/v1/guardian/approvals/abc/approve"), true);
});
test("threshold preferences reject negatives, exponents and excess precision", () => {
  for (const thresholdUsdc of ["-1", "1e3", "Infinity", "1.0000001", "1000000000"])
    assert.equal(
      prefs.safeParse({ wallets: { w: { enabled: true, thresholdUsdc } } }).success,
      false,
    );
  assert.equal(
    prefs.safeParse({ wallets: { w: { enabled: true, thresholdUsdc: "5.123456" } } }).success,
    true,
  );
});
