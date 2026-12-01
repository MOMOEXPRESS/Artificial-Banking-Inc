import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { after, before, it } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "abi-voice-"));
process.env.POLICYVAULT_DB = join(dir, "voice.db");
process.env.ABI_KEY_PEPPER = "voice-test-pepper";
process.env.ABI_NO_LISTEN = "1";
process.env.POLICYVAULT_MOCK_TRANSFER = "1";
process.env.ABI_CHAT_LLM = "1";
process.env.OPENAI_API_KEY = "sk-voice-test-never-sent";
const { app } = await import("./index.js");
const { store } = await import("./store.js");
const { updateAiSettings } = await import("./abi-agent/ai-settings.js");
const { ensureWorkspaces, createWorkspace } = await import("./workspaces.js");
let base = "";
let server: ReturnType<typeof app.listen>;
const original = globalThis.fetch;
let providerCalls = 0;
let providerStatus = 200;
let session: Record<string, unknown> | undefined;
before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  globalThis.fetch = async (url, init) => {
    if (String(url) === "https://api.openai.com/v1/realtime/calls") {
      providerCalls++;
      const body = init?.body as FormData;
      session = JSON.parse(String(body.get("session")));
      return new Response(
        providerStatus === 200
          ? "v=0\r\ns=ABI voice test\r\n"
          : "private-provider-diagnostics-must-not-leak",
        { status: providerStatus },
      );
    }
    return original(url, init);
  };
});
after(() => {
  globalThis.fetch = original;
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});
function post(
  key?: string,
  body: unknown = { sdp: "v=0\r\ns=ABI browser offer\r\n" },
  workspace?: string,
) {
  return fetch(`${base}/v1/guardian/chat/voice/session`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(workspace ? { "x-abi-workspace": workspace } : {}),
    },
    body: JSON.stringify(body),
  });
}
it("rejects unauthenticated and viewer voice sessions", async () => {
  assert.equal((await post()).status, 401);
  const org = store.createOrg("Voice viewer", 0n);
  const viewer = store.createGuardian(org.id, "Viewer", "viewer");
  assert.equal((await post(viewer.guardianKey)).status, 403);
  assert.equal(providerCalls, 0);
});
it("requires explicit model consent and refuses custom provider egress", async () => {
  const org = store.createOrg("Voice consent", 0n);
  assert.equal((await post(org.guardianKey)).status, 409);
  updateAiSettings(org.id, { mode: "platform", baseUrl: "https://example.com/v1" });
  assert.equal((await post(org.guardianKey)).status, 409);
  assert.equal(providerCalls, 0);
});
it("validates SDP before provider use", async () => {
  const org = store.createOrg("Voice validation", 0n);
  updateAiSettings(org.id, { mode: "platform" });
  assert.equal((await post(org.guardianKey, { sdp: "not a valid SDP offer" })).status, 400);
  assert.equal((await post(org.guardianKey, { sdp: "v=0" + "x".repeat(64_000) })).status, 400);
  assert.equal(
    (await post(org.guardianKey, { sdp: "v=0 valid offer text here", apiKey: "no-client-keys" }))
      .status,
    400,
  );
  assert.equal(providerCalls, 0);
});
it("returns SDP alone with server-owned tools, bounded output and no credentials", async () => {
  const org = store.createOrg("Voice SDP", 0n);
  updateAiSettings(org.id, { mode: "platform" });
  const response = await post(org.guardianKey);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const value = await response.text();
  assert.match(value, /v=0/);
  assert.equal(value.includes("sk-"), false);
  assert.deepEqual(Object.keys(JSON.parse(value)), ["sdp"]);
  assert.equal(session?.model, "gpt-realtime-2.1-mini");
  assert.equal(session?.max_output_tokens, 512);
  assert.deepEqual(
    (session?.tools as { name: string }[]).map((t) => t.name),
    ["ask_abi"],
  );
});
it("keeps workspace opt-in separate and rejects another account’s workspace", async () => {
  const org = store.createOrg("Scoped voice", 0n),
    foreign = store.createOrg("Foreign voice", 0n);
  const general = ensureWorkspaces(org.id)[0]!;
  const travel = createWorkspace(org.id, "Travel", crypto.randomUUID());
  updateAiSettings(org.id, { mode: "platform" });
  assert.equal((await post(org.guardianKey, undefined, String(general.id))).status, 200);
  assert.equal((await post(org.guardianKey, undefined, travel.id)).status, 409);
  const other = ensureWorkspaces(foreign.id)[0]!;
  assert.equal((await post(org.guardianKey, undefined, String(other.id))).status, 404);
});
it("hides provider errors and limits session creation", async () => {
  const org = store.createOrg("Voice failure", 0n);
  updateAiSettings(org.id, { mode: "platform" });
  providerStatus = 401;
  const first = await post(org.guardianKey);
  assert.equal(first.status, 502);
  assert.equal((await first.text()).includes("private-provider"), false);
  providerStatus = 200;
  await post(org.guardianKey);
  await post(org.guardianKey);
  const limited = await post(org.guardianKey);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
});

it("searches the same browse-only catalogue as the website without inventing checkout", async () => {
  const { runTool } = await import("./abi-agent/tools.js");
  const org = store.createOrg("Catalogue voice", 0n);
  const result = runTool(org.id, "search_products", { q: "balsamic vinegar" });
  const data = result.data as {
    directoryTotal: number;
    directory: { id: string; provider: string; purchaseEnabled: boolean; status: string }[];
  };
  assert.ok(data.directoryTotal > 0);
  assert.ok(
    data.directory.every(
      (p) => p.provider === "RH Amar" && p.purchaseEnabled === false && p.status === "browse-only",
    ),
  );
  const details = runTool(org.id, "product_detail", { productId: data.directory[0].id });
  assert.equal(details.data?.purchaseEnabled, false);
  assert.match(details.text, /confirmation/);
});
