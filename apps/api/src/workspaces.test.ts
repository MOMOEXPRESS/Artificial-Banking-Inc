import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
const directory = mkdtempSync(join(tmpdir(), "abi-workspaces-"));
process.env.POLICYVAULT_DB = join(directory, "test.db");
process.env.ABI_KEY_PEPPER = "test-pepper";
process.env.ABI_NO_LISTEN = "1";
process.env.ABI_CHAT_LLM = "0";
const { store, commerceDatabase } = await import("./store.js");
const {
  ensureWorkspaces,
  createWorkspace,
  findWorkspace,
  viewWorkspace,
  connectAgent,
  setCard,
  allocateWorkspace,
  reserveCard,
  finishCardReservation,
} = await import("./workspaces.js");
const { agentFundingContext, executeIntent } = await import("./engine.js");
const { workspaceRequest } = await import("./workspace-context.js");
after(() => rmSync(directory, { recursive: true, force: true }));
function setup() {
  const org = store.createOrg("Workspace test", 100_000_000n);
  const general = ensureWorkspaces(org.id)[0]!;
  const travel = createWorkspace(org.id, "Travel", crypto.randomUUID());
  return { org, general: viewWorkspace(org.id, String(general.id)), travel };
}
test("allocations increase workspace funds without raising its daily spending limit", () => {
  const { org, general, travel } = setup();
  setCard(org.id, travel.id, { limitUsdc: "1000", periodLimits: { day: "20" } });
  allocateWorkspace(org.id, general.id, travel.id, "45", crypto.randomUUID());
  allocateWorkspace(org.id, general.id, travel.id, "20", crypto.randomUUID());
  let w = viewWorkspace(org.id, travel.id);
  assert.equal(w.balance.availableUsdc, "65");
  assert.equal(w.card.remainingUsdc, "20");
  allocateWorkspace(org.id, general.id, travel.id, "20", crypto.randomUUID());
  w = viewWorkspace(org.id, travel.id);
  assert.equal(w.balance.availableUsdc, "85");
  assert.equal(w.card.remainingUsdc, "20");
  assert.equal(viewWorkspace(org.id, general.id).balance.availableUsdc, "15");
  setCard(org.id, travel.id, { status: "frozen" });
  assert.equal(viewWorkspace(org.id, travel.id).card.remainingUsdc, "0");
  assert.equal(viewWorkspace(org.id, travel.id).balance.availableUsdc, "85");
});
test("a reservation awaiting its ledger hold reduces available card capacity and a release restores it", () => {
  const { org, general } = setup();
  setCard(org.id, general.id, { limitUsdc: "1000" });
  const connection = connectAgent(org.id, general.id, {
    name: "Buyer",
    pay: true,
    ttlHours: 24,
    key: crypto.randomUUID(),
  });
  assert.equal(reserveCard(connection.agentId, "awaiting-ledger", 25_000_000n, "pay"), true);
  const reserved = viewWorkspace(org.id, general.id);
  assert.equal(reserved.balance.availableUsdc, "100");
  assert.equal(reserved.card.remainingUsdc, "75");
  finishCardReservation("awaiting-ledger", "released");
  assert.equal(viewWorkspace(org.id, general.id).card.remainingUsdc, "100");
});
test("tool selection is enforced before reservations and fails closed on corrupt rules", () => {
  const { org, general } = setup();
  setCard(org.id, general.id, { limitUsdc: "20" });
  const connection = connectAgent(org.id, general.id, {
    name: "Restricted",
    pay: true,
    ttlHours: 24,
    key: crypto.randomUUID(),
  });
  commerceDatabase()
    .prepare("INSERT INTO abi_card_services(card_id,allowed_json) VALUES (?,?)")
    .run(general.card.id, JSON.stringify(["https://example.invalid/search"]));
  assert.throws(
    () =>
      reserveCard(
        connection.agentId,
        "blocked",
        1_000_000n,
        "pay_api",
        "https://example.invalid/export",
      ),
    /not enabled/,
  );
  assert.equal(
    reserveCard(
      connection.agentId,
      "allowed",
      1_000_000n,
      "pay_api",
      "https://example.invalid/search?q=hello",
    ),
    true,
  );
  finishCardReservation("allowed", "released");
  assert.throws(
    () => setCard(org.id, general.id, { services: ["https://unpublished.invalid/tool"] }),
    /published/,
  );
  commerceDatabase()
    .prepare("UPDATE abi_card_services SET allowed_json='broken' WHERE card_id=?")
    .run(general.card.id);
  assert.throws(
    () =>
      reserveCard(
        connection.agentId,
        "corrupt",
        1_000_000n,
        "pay_api",
        "https://example.invalid/search",
      ),
    /not enabled/,
  );
  setCard(org.id, general.id, { services: null });
  assert.equal(viewWorkspace(org.id, general.id).card.services, null);
  assert.equal(
    reserveCard(connection.agentId, "all", 1_000_000n, "pay_api", "https://example.invalid/export"),
    true,
  );
  finishCardReservation("all", "released");
  assert.equal(store.reconcileOrg(org.id).ok, true);
});

test("workspace creation is atomic, zero-funded and idempotent with exactly one card", () => {
  const { org, travel } = setup();
  const key = crypto.randomUUID();
  const a = createWorkspace(org.id, "Research", key),
    b = createWorkspace(org.id, "Research", key);
  assert.equal(a.id, b.id);
  assert.equal(a.balance.availableUsdc, "0");
  assert.equal(a.card.limitUsdc, "0");
  assert.equal(a.connections.length, 0);
  assert.equal(
    (
      commerceDatabase()
        .prepare("SELECT COUNT(*) n FROM abi_workspace_cards WHERE workspace_id=?")
        .get(a.id) as { n: number }
    ).n,
    1,
  );
  assert.throws(() => createWorkspace(org.id, "Different", key), /already used/);
  assert.equal(viewWorkspace(org.id, travel.id).balance.availableUsdc, "0");
  assert.equal(store.reconcileOrg(org.id).ok, true);
});
test("legacy backfill retains real balances and does not create workspaces for labels", () => {
  const org = store.createOrg("Legacy", 80_000_000n);
  const budget = store.createDepartment(org.id, "Existing");
  const a = store.createAgent(org.id, "Old agent", budget.id);
  store.createAgentGroup(org.id, "Label one", budget.id);
  store.createAgentGroup(org.id, "Label two", budget.id);
  const before = [...store.getAccountMap(org.id)].map(([id, a]) => [id, a.balanceMicro.toString()]);
  ensureWorkspaces(org.id);
  ensureWorkspaces(org.id);
  assert.equal(ensureWorkspaces(org.id).length, 2);
  for (const [id, balance] of before)
    assert.equal(store.getAccountMap(org.id).get(String(id))?.balanceMicro.toString(), balance);
  assert.equal(store.getAgentByKey(a.apiKey)?.id, a.agentId);
  assert.equal(agentFundingContext(a.agentId, org.id)?.availableId, `dept:${budget.id}:available`);
});
test("allocation moves available funds once, shares a receipt and never resets limits", () => {
  const { org, general, travel } = setup();
  setCard(org.id, travel.id, { limitUsdc: "12" });
  const key = crypto.randomUUID();
  const a = allocateWorkspace(org.id, general.id, travel.id, "25", key),
    b = allocateWorkspace(org.id, general.id, travel.id, "25", key);
  assert.equal(a.id, b.id);
  assert.equal(viewWorkspace(org.id, general.id).balance.availableUsdc, "75");
  assert.equal(viewWorkspace(org.id, travel.id).balance.availableUsdc, "25");
  assert.equal(viewWorkspace(org.id, travel.id).card.limitUsdc, "12");
  assert.equal(store.reconcileOrg(org.id).ok, true);
  assert.throws(
    () => allocateWorkspace(org.id, general.id, travel.id, "26", key),
    /different details/,
  );
  assert.throws(
    () => allocateWorkspace(org.id, general.id, general.id, "1", crypto.randomUUID()),
    /different workspaces/,
  );
  const other = setup();
  assert.throws(
    () => allocateWorkspace(org.id, general.id, other.travel.id, "1", crypto.randomUUID()),
    /Choose a workspace/,
  );
});
test("large allocations preserve treasury review and retries do not move funds", () => {
  const { org, general, travel } = setup(),
    key = crypto.randomUUID();
  const result = allocateWorkspace(org.id, general.id, travel.id, "75", key);
  assert.equal(result.status, "pending");
  assert.equal(result.journal_id, null);
  assert.equal(allocateWorkspace(org.id, general.id, travel.id, "75", key).status, "pending");
  assert.equal(viewWorkspace(org.id, general.id).balance.availableUsdc, "100");
  assert.equal(viewWorkspace(org.id, travel.id).balance.availableUsdc, "0");
});
test("separate agent keys share card capacity and cannot retarget funding", async () => {
  const { org, travel } = setup();
  setCard(org.id, travel.id, { limitUsdc: "100" });
  const a = connectAgent(org.id, travel.id, {
      name: "One",
      pay: true,
      ttlHours: 24,
      key: crypto.randomUUID(),
    }),
    b = connectAgent(org.id, travel.id, {
      name: "Two",
      pay: true,
      ttlHours: 24,
      key: crypto.randomUUID(),
    });
  assert.notEqual(a.sessionKey.token, b.sessionKey.token);
  assert.equal(store.getSessionByToken(a.sessionKey.token!)?.agent.id, a.agentId);
  assert.equal(
    agentFundingContext(a.agentId, org.id)?.availableId,
    agentFundingContext(b.agentId, org.id)?.availableId,
  );
  const attempts = await Promise.allSettled([
    Promise.resolve().then(() => reserveCard(a.agentId, "intent_a", 75_000_000n, "pay")),
    Promise.resolve().then(() => reserveCard(b.agentId, "intent_b", 75_000_000n, "pay")),
  ]);
  assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 1);
  assert.equal(viewWorkspace(org.id, travel.id).card.pendingUsdc, "75");
  const other = createWorkspace(org.id, "Other", crypto.randomUUID());
  assert.equal(
    store.assignAgentBudget(org.id, a.agentId, String(findWorkspace(org.id, other.id).funding_id)),
    "invalid",
  );
  finishCardReservation("intent_a", "released");
  assert.equal(viewWorkspace(org.id, travel.id).card.pendingUsdc, "0");
});
test("freezing a card stops all its keys without invalidating read access or refund mappings", async () => {
  const { org, travel } = setup();
  const a = connectAgent(org.id, travel.id, {
    name: "One",
    pay: true,
    ttlHours: 24,
    key: crypto.randomUUID(),
  });
  setCard(org.id, travel.id, { status: "frozen" });
  assert.ok(store.getSessionByToken(a.sessionKey.token!));
  assert.throws(() => reserveCard(a.agentId, "freeze", 1n, "pay"), /frozen/);
  assert.ok(agentFundingContext(a.agentId, org.id));
  const result = await executeIntent({
    orgId: org.id,
    agentId: a.agentId,
    intentId: "freeze_api",
    tool: "pay",
    amountMicro: 1n,
    amountUsdc: "0.000001",
    destination: "vendor:test",
  });
  assert.equal(result.ok, false);
  assert.equal((result.payload.error as { code: string }).code, "CARD_FROZEN");
});
test("scoped conversation and durable notes never cross workspaces", () => {
  const { org, general, travel } = setup();
  store.appendChatMessage({ orgId: org.id, role: "user", kind: "text", body: "Legacy General" });
  workspaceRequest.run({ orgId: org.id, workspaceId: travel.id }, () => {
    store.appendChatMessage({ orgId: org.id, role: "user", kind: "text", body: "Travel private" });
    store.addAbiMemory(org.id, "travel only");
    assert.equal(store.listChatMessages(org.id).length, 1);
    assert.equal(store.listAbiMemories(org.id).length, 1);
  });
  workspaceRequest.run({ orgId: org.id, workspaceId: general.id }, () => {
    assert.deepEqual(
      store.listChatMessages(org.id).map((m) => m.body),
      ["Legacy General"],
    );
    assert.equal(store.listAbiMemories(org.id).length, 0);
    store.clearAbiMemories(org.id);
  });
  workspaceRequest.run({ orgId: org.id, workspaceId: travel.id }, () =>
    assert.equal(store.listAbiMemories(org.id).length, 1),
  );
});

test("independent calendar caps apply together, include in-flight amounts, and can be removed without resetting spend", () => {
  const { org, general } = setup();
  setCard(org.id, general.id, {
    limitUsdc: "100",
    periodLimits: { day: "6", week: "8", month: "10" },
  });
  const a = connectAgent(org.id, general.id, {
    name: "Caps",
    pay: true,
    ttlHours: 24,
    key: crypto.randomUUID(),
  });
  reserveCard(a.agentId, "calendar-first", 5_000_000n, "pay");
  assert.throws(() => reserveCard(a.agentId, "calendar-day", 2_000_000n, "pay"), /day limit/);
  setCard(org.id, general.id, { periodLimits: { day: null, week: "6" } });
  assert.throws(() => reserveCard(a.agentId, "calendar-week", 2_000_000n, "pay"), /week limit/);
  setCard(org.id, general.id, { periodLimits: { week: null, month: "6" } });
  assert.throws(() => reserveCard(a.agentId, "calendar-month", 2_000_000n, "pay"), /month limit/);
  setCard(org.id, general.id, { periodLimits: { month: null } });
  assert.equal(viewWorkspace(org.id, general.id).card.pendingUsdc, "5");
  assert.equal(viewWorkspace(org.id, general.id).card.periodLimits.month, undefined);
  reserveCard(a.agentId, "calendar-second", 2_000_000n, "pay");
  assert.equal(viewWorkspace(org.id, general.id).card.pendingUsdc, "7");
});
test("an unresolved authorization continues reserving capacity after calendar reset", () => {
  const { org, general } = setup();
  setCard(org.id, general.id, { limitUsdc: "100", period: "day", periodLimits: { day: "10" } });
  const a = connectAgent(org.id, general.id, {
    name: "Overnight",
    pay: true,
    ttlHours: 24,
    key: crypto.randomUUID(),
  });
  reserveCard(a.agentId, "overnight-hold", 9_000_000n, "pay");
  commerceDatabase()
    .prepare("UPDATE abi_card_reservations SET created_at=? WHERE intent_id=?")
    .run("2000-01-01T00:00:00.000Z", "overnight-hold");
  assert.equal(viewWorkspace(org.id, general.id).card.periodLimits.day?.pendingUsdc, "9");
  assert.throws(() => reserveCard(a.agentId, "overnight-next", 2_000_000n, "pay"), /day limit/);
  finishCardReservation("overnight-hold", "released");
  reserveCard(a.agentId, "overnight-next", 2_000_000n, "pay");
});
test("workspace governance enforces sharing, approval ceilings, quorum and durable member removal", async () => {
  const { workspaceGovernance, saveWorkspaceGovernance, setWorkspaceMember, workspaceVoteGate } =
    await import("./workspace-governance.js");
  const { canUseWorkspace } = await import("./workspaces.js");
  const { org, general, travel } = setup();
  const owner = store.createUser({
    email: `${crypto.randomUUID()}@test.invalid`,
    name: "Owner",
    passwordHash: "x",
  });
  const approver = store.createUser({
    email: `${crypto.randomUUID()}@test.invalid`,
    name: "Approver",
    passwordHash: "x",
  });
  if ("conflict" in owner || "conflict" in approver) throw Error("duplicate fixture");
  store.addMembership(owner.id, org.id, "owner");
  store.addMembership(approver.id, org.id, "approver");
  const a = connectAgent(org.id, travel.id, {
    name: "Governed",
    pay: true,
    ttlHours: 24,
    key: crypto.randomUUID(),
  });
  assert.equal(workspaceVoteGate(org.id, a.agentId, `user:${approver.id}`, 1n).ok, false);
  setWorkspaceMember(org.id, travel.id, {
    userId: approver.id,
    enabled: true,
    role: "approver",
    maxApproveUsdc: "5",
  });
  assert.equal(workspaceVoteGate(org.id, a.agentId, `user:${approver.id}`, 5_000_000n).ok, true);
  assert.equal(workspaceVoteGate(org.id, a.agentId, `user:${approver.id}`, 5_000_001n).ok, false);
  saveWorkspaceGovernance(org.id, travel.id, 2);
  assert.throws(
    () => setWorkspaceMember(org.id, travel.id, { userId: approver.id, enabled: false }),
    /Lower the required/,
  );
  assert.equal(workspaceGovernance(org.id, travel.id).effectiveQuorum, 2);
  saveWorkspaceGovernance(org.id, travel.id, 1);
  setWorkspaceMember(org.id, general.id, { userId: approver.id, enabled: false });
  ensureWorkspaces(org.id);
  assert.equal(canUseWorkspace(org.id, general.id, "approver", approver.id), false);
});

test("low-balance alerts fire on crossing and rearm after recovery, with preference opt-out", async () => {
  const { runBalanceAlerts } = await import("./jobs/balance-alerts.js");
  const { org, general } = setup();
  store.setNotificationPreferences(org.id, {
    balanceAlerts: true,
    productUpdates: false,
    wallets: { [general.id]: { enabled: true, thresholdUsdc: "101" } },
  });
  const lows = () =>
    store.listNotifications(org.id, { limit: 100 }).filter((n) => n.kind === "balance.low");
  runBalanceAlerts();
  runBalanceAlerts();
  assert.equal(lows().length, 1);
  store.setNotificationPreferences(org.id, {
    balanceAlerts: false,
    productUpdates: false,
    wallets: { [general.id]: { enabled: true, thresholdUsdc: "101" } },
  });
  runBalanceAlerts();
  assert.equal(lows().length, 1);
  assert.equal(store.transitionBalanceAlert(org.id, general.id, true), true);
  assert.equal(store.transitionBalanceAlert(org.id, general.id, true), false);
  store.transitionBalanceAlert(org.id, general.id, false);
  assert.equal(store.transitionBalanceAlert(org.id, general.id, true), true);
});

test("Admin and Member workspace sharing never grants an approval seat", async () => {
  const { workspaceGovernance, workspaceVoteGate } = await import("./workspace-governance.js");
  const { org, general } = setup();
  setCard(org.id, general.id, { limitUsdc: "50" });
  const agent = connectAgent(org.id, general.id, {
    name: "Shared agent",
    pay: true,
    ttlHours: 24,
    key: crypto.randomUUID(),
  });
  for (const role of ["admin", "member"] as const) {
    const user = store.createUser({
      email: crypto.randomUUID() + "@example.com",
      name: role,
      passwordHash: "x",
    });
    if ("conflict" in user) throw Error("duplicate");
    store.addMembership(user.id, org.id, role);
    commerceDatabase()
      .prepare("INSERT INTO abi_workspace_members(workspace_id,user_id) VALUES(?,?)")
      .run(general.id, user.id);
    const member = workspaceGovernance(org.id, general.id).members.find(
      (m) => m.userId === user.id,
    )!;
    assert.equal(member.enabled, true);
    assert.equal(member.role, "viewer");
    assert.equal(workspaceVoteGate(org.id, agent.agentId, "user:" + user.id, 1n).ok, false);
  }
});

test("calendar hierarchy validates merged partial updates atomically and allows freezing", () => {
  const { org, general } = setup();
  setCard(org.id, general.id, {
    limitUsdc: "1000",
    periodLimits: { day: "100", week: "500", month: "1000" },
  });
  assert.throws(
    () => setCard(org.id, general.id, { periodLimits: { day: "600" } }),
    /daily limit cannot exceed the weekly/,
  );
  assert.equal(viewWorkspace(org.id, general.id).card.periodLimits.day?.limitUsdc, "100");
  assert.throws(
    () => setCard(org.id, general.id, { limitUsdc: "600", period: "day" }),
    /daily limit cannot exceed the weekly/,
  );
  assert.throws(
    () => setCard(org.id, general.id, { periodLimits: { month: "50" } }),
    /daily limit cannot exceed the monthly|weekly limit cannot exceed the monthly/,
  );
  setCard(org.id, general.id, { status: "frozen" });
  assert.equal(viewWorkspace(org.id, general.id).card.status, "frozen");
  setCard(org.id, general.id, { periodLimits: { day: "0", week: "0" } });
});
