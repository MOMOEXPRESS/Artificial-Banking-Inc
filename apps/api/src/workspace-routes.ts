import { recordNotification } from "./notifications.js";
import { syncDepositsForBalanceRead } from "./chain/sync-deposits.js";
import { accountTreasuryView, allocateAccountTreasury } from "./account-treasury.js";
import {
  workspaceGovernance,
  saveWorkspaceGovernance,
  setWorkspaceMember,
} from "./workspace-governance.js";
import type express from "express";
import { z } from "zod";
import { commerceDatabase, store, sellerStore, type OrgRow } from "./store.js";
import { createWalletKey, listWalletKeys, changeWalletKey } from "./wallet-keys.js";
import {
  canUseWorkspace,
  allocationView,
  WorkspaceError,
  ensureWorkspaces,
  createWorkspace,
  viewWorkspace,
  findWorkspace,
  setCard,
  connectAgent,
  allocateWorkspace,
  workspaceForAgent,
} from "./workspaces.js";
import { currentUser } from "./routes/auth-routes.js";
import {
  PrivyTrialError,
  privyTrialStatus,
  provisionPrivyTrial,
  verifyPrivyTrial,
} from "./privy-trial.js";
import { parseCookies, PARTNER_SESSION_COOKIE } from "./auth/session.js";
import { CustomerWalletError } from "./customer-wallets.js";
import { IdentityError } from "./auth/supabase.js";
import { WALLET_ASSETS } from "./wallet-assets.js";
import { accountMfaProblem } from "./auth/mfa-check.js";
import { prepareManagedSend, confirmManagedSend, managedSends } from "./managed-wallet-sends.js";
import {
  ManagedWalletError,
  managedWalletStatus,
  provisionManagedWallet,
  selectManagedAsset,
  managedWalletSummary,
} from "./managed-wallets.js";

type GuardianRoute = (
  fn: (org: OrgRow, req: express.Request, res: express.Response) => unknown,
  opts?: { ownerOnly?: boolean },
) => express.RequestHandler;
const key = z
  .string()
  .min(16)
  .max(100)
  .regex(/^[\w:-]+$/);
const walletAssetId = z.enum(WALLET_ASSETS.map((a) => a.id));
const walletViewOptions = z
  .object({ assetId: walletAssetId.optional(), sourceAccount: z.enum(["USDC", "ETH"]).optional() })
  .strict();
const amount = z.string().regex(/^\d{1,12}(\.\d{1,6})?$/);
export function registerWorkspaceRoutes(
  app: express.Express,
  deps: {
    guardianRoute: GuardianRoute;
    authAgent: (
      req: express.Request,
    ) => { orgId: string; agentId: string; scopes: string[]; sessionId?: string } | null;
  },
) {
  app.get("/v1/account/workspaces", (req, res, next) => {
    void (async () => {
      const me = currentUser(req);
      if (!me) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
      const active = store
        .listMembershipsForUser(me.user.id)
        .find((m) => m.orgId === req.header("x-abi-org") && m.role === "owner");
      const sync = active ? await syncDepositsForBalanceRead(active.orgId) : undefined;
      const workspaces = store.listMembershipsForUser(me.user.id).flatMap((m) =>
        ensureWorkspaces(m.orgId)
          .filter((w) => canUseWorkspace(m.orgId, String(w.id), m.role, me.user.id))
          .map((w) => ({
            ...viewWorkspace(m.orgId, String(w.id)),
            wallet: m.role === "owner" ? managedWalletSummary(m.orgId, String(w.id)) : undefined,
            role: m.role,
          })),
      );
      return res.json({
        workspaces,
        depositSync: sync
          ? { ok: sync.ok && !sync.logsError, backfillPending: sync.snap.scanIncomplete }
          : undefined,
      });
    })().catch(next);
  });
  const route = (
    fn: (org: OrgRow, req: express.Request, res: express.Response) => unknown,
    owner = false,
  ) =>
    deps.guardianRoute(
      async (org, req, res) => {
        try {
          const ctx = (req as express.Request & { guardianCtx?: { role: string } }).guardianCtx;
          if (
            req.params.workspaceId &&
            !canUseWorkspace(
              org.id,
              String(req.params.workspaceId),
              ctx?.role ?? "viewer",
              currentUser(req)?.user.id,
            )
          )
            throw new WorkspaceError(
              "WORKSPACE_FORBIDDEN",
              "This workspace has not been shared with you.",
              403,
            );
          return await fn(org, req, res);
        } catch (e) {
          if (e instanceof WorkspaceError)
            return res.status(e.status).json({ error: { code: e.code, message: e.message } });
          if (e instanceof PrivyTrialError)
            return res.status(e.status).json({ error: { code: e.code, message: e.message } });
          if (e instanceof CustomerWalletError || e instanceof IdentityError)
            return res.status(e.status).json({ error: { code: e.code, message: e.message } });
          if (e instanceof ManagedWalletError)
            return res.status(e.status).json({ error: { code: e.code, message: e.message } });
          throw e;
        }
      },
      { ownerOnly: owner },
    );
  app.get(
    "/v1/guardian/workspaces/:workspaceId/wallet",
    route(async (org, req, res) => {
      const me = currentUser(req);
      if (!me) return res.status(401).json({ error: { code: "HUMAN_SESSION_REQUIRED" } });
      res.setHeader("Cache-Control", "no-store");
      return res.json(
        await managedWalletStatus(
          org.id,
          String(req.params.workspaceId),
          me.user.id,
          undefined,
          walletViewOptions.parse(req.query),
        ),
      );
    }, true),
  );
  app.post(
    "/v1/guardian/workspaces/:workspaceId/wallet",
    route(async (org, req, res) => {
      const options = walletViewOptions.parse(req.body);
      const me = currentUser(req);
      if (!me)
        return res.status(401).json({
          error: {
            code: "HUMAN_SESSION_REQUIRED",
            message: "Sign in to your ABI account to set up its wallet.",
          },
        });
      return res.json(
        await provisionManagedWallet(
          org.id,
          String(req.params.workspaceId),
          me.user.id,
          undefined,
          options,
        ),
      );
    }, true),
  );
  app.patch(
    "/v1/guardian/workspaces/:workspaceId/wallet",
    route(async (org, req, res) => {
      const me = currentUser(req);
      if (!me) return res.status(401).json({ error: { code: "HUMAN_SESSION_REQUIRED" } });
      const body = z.object({ assetId: walletAssetId }).strict().parse(req.body);
      selectManagedAsset(org.id, String(req.params.workspaceId), me.user.id, body.assetId);
      await provisionManagedWallet(org.id, String(req.params.workspaceId), me.user.id);
      return res.json(
        await managedWalletStatus(org.id, String(req.params.workspaceId), me.user.id),
      );
    }, true),
  );
  app.get(
    "/v1/guardian/workspaces/:workspaceId/wallet/sends",
    route(async (org, req, res) => {
      const me = currentUser(req);
      if (!me) return res.status(401).json({ error: { code: "HUMAN_SESSION_REQUIRED" } });
      res.setHeader("Cache-Control", "no-store");
      return res.json({
        sends: await managedSends(org.id, String(req.params.workspaceId), me.user.id),
      });
    }, true),
  );
  app.post(
    "/v1/guardian/workspaces/:workspaceId/wallet/sends",
    route(async (org, req, res) => {
      const me = currentUser(req);
      if (!me) return res.status(401).json({ error: { code: "HUMAN_SESSION_REQUIRED" } });
      const shape = {
        assetId: walletAssetId,
        amount: z.string().max(44),
        sourceAccount: z.enum(["USDC", "ETH"]).optional(),
      };
      const body = z
        .union([
          z.object({ ...shape, recipient: z.string().max(42) }).strict(),
          z.object({ ...shape, toWorkspaceId: z.string().max(80) }).strict(),
        ])
        .parse(req.body);
      if ("toWorkspaceId" in body) {
        await provisionManagedWallet(org.id, body.toWorkspaceId, me.user.id, undefined, {
          assetId: body.assetId,
        });
      }
      return res
        .status(201)
        .json(await prepareManagedSend(org.id, String(req.params.workspaceId), me.user.id, body));
    }, true),
  );
  app.post(
    "/v1/guardian/workspaces/:workspaceId/wallet/sends/:sendId/confirm",
    route(async (org, req, res) => {
      const me = currentUser(req);
      if (!me) return res.status(401).json({ error: { code: "HUMAN_SESSION_REQUIRED" } });
      const body = z
        .object({ code: z.string().max(100).optional() })
        .strict()
        .parse(req.body);
      const factor = accountMfaProblem(me.user.id, body.code);
      if (factor) return res.status(403).json({ error: factor });
      return res.json(
        await confirmManagedSend(
          org.id,
          String(req.params.workspaceId),
          me.user.id,
          String(req.params.sendId),
        ),
      );
    }, true),
  );
  app.get(
    "/v1/guardian/workspaces/:workspaceId/privy",
    route(
      (org, req, res) => res.json(privyTrialStatus(org.id, String(req.params.workspaceId))),
      true,
    ),
  );
  app.post(
    "/v1/guardian/workspaces/:workspaceId/privy",
    route(async (org, req, res) => {
      z.object({ acknowledgeTestOnly: z.literal(true) })
        .strict()
        .parse(req.body);
      res.json(await provisionPrivyTrial(org.id, String(req.params.workspaceId)));
    }, true),
  );
  app.post(
    "/v1/guardian/workspaces/:workspaceId/privy/verify",
    route(async (org, req, res) => {
      z.object({}).strict().parse(req.body);
      res.json(await verifyPrivyTrial(org.id, String(req.params.workspaceId)));
    }, true),
  );
  app.get(
    "/v1/guardian/workspaces",
    route(async (org, _req, res) => {
      const sync = await syncDepositsForBalanceRead(org.id);
      return res.json({
        depositSync: sync
          ? { ok: sync.ok && !sync.logsError, backfillPending: sync.snap.scanIncomplete }
          : undefined,
        workspaces: ensureWorkspaces(org.id)
          .filter((w) =>
            canUseWorkspace(
              org.id,
              String(w.id),
              (_req as express.Request & { guardianCtx?: { role: string } }).guardianCtx?.role ??
                "viewer",
              currentUser(_req)?.user.id,
            ),
          )
          .map((w) => viewWorkspace(org.id, String(w.id))),
      });
    }),
  );
  app.post(
    "/v1/guardian/workspaces",
    route(async (org, req, res) => {
      const b = z
        .object({ name: z.string().trim().min(1).max(80), idempotencyKey: key })
        .strict()
        .parse(req.body);
      ensureWorkspaces(org.id);
      const previous = commerceDatabase()
        .prepare("SELECT id FROM abi_workspaces WHERE org_id=? AND create_key=?")
        .get(org.id, b.idempotencyKey);
      const workspace = createWorkspace(org.id, b.name, b.idempotencyKey);
      if (!previous)
        recordNotification(org.id, "card.created", {
          workspaceId: workspace.id,
          cardId: workspace.card.id,
          workspaceName: workspace.name,
        });
      return res.status(201).json({ workspace });
    }, true),
  );
  app.get(
    "/v1/guardian/workspaces/:workspaceId",
    route((org, req, res) =>
      res.json({ workspace: viewWorkspace(org.id, String(req.params.workspaceId)) }),
    ),
  );
  app.patch(
    "/v1/guardian/workspaces/:workspaceId/card",
    route((org, req, res) => {
      const b = z
        .object({
          status: z.enum(["active", "frozen"]).optional(),
          limitUsdc: amount.optional(),
          period: z.enum(["day", "week", "month", "total"]).optional(),
          allowRecurring: z.boolean().optional(),
          periodLimits: z
            .object({
              day: amount.nullable().optional(),
              week: amount.nullable().optional(),
              month: amount.nullable().optional(),
            })
            .strict()
            .optional(),
          services: z.array(z.string().url().max(2048)).max(500).nullable().optional(),
        })
        .strict()
        .parse(req.body);
      return res.json({ workspace: setCard(org.id, String(req.params.workspaceId), b) });
    }, true),
  );
  app.post(
    "/v1/guardian/workspaces/:workspaceId/connections",
    route((org, req, res) => {
      const b = z
        .object({
          name: z.string().trim().min(1).max(80),
          pay: z.boolean().default(false),
          ttlHours: z.number().int().min(1).max(720).default(24),
          idempotencyKey: key,
        })
        .strict()
        .parse(req.body);
      return res
        .status(201)
        .json(
          connectAgent(org.id, String(req.params.workspaceId), { ...b, key: b.idempotencyKey }),
        );
    }, true),
  );
  app.get(
    "/v1/guardian/wallet-keys",
    route((org, _req, res) => res.json({ keys: listWalletKeys(org.id) }), true),
  );
  app.post(
    "/v1/guardian/wallet-keys",
    route((org, req, res) => {
      const input = z
        .object({
          name: z.string().trim().min(1).max(80),
          workspaceIds: z.array(z.string().min(1).max(100)).min(1).max(20),
          permissions: z
            .array(z.enum(["wallets:create", "cards:manage", "keys:manage"]))
            .max(3)
            .default([]),
          pay: z.boolean().default(false),
          ttlHours: z.number().int().min(1).max(720).default(24),
          idempotencyKey: key,
        })
        .strict()
        .parse(req.body);
      return res.status(201).json(createWalletKey(org.id, input));
    }, true),
  );
  app.post(
    "/v1/guardian/wallet-keys/:keyId/:operation",
    route((org, req, res) => {
      const operation = z.enum(["rotate", "revoke"]).parse(req.params.operation);
      return res.json(changeWalletKey(org.id, String(req.params.keyId), operation));
    }, true),
  );
  app.get(
    "/v1/guardian/spending-services",
    route((_org, _req, res) =>
      res.json({
        services: sellerStore.listDirectoryOffers().map((o) => ({
          id: o.id,
          name: o.title,
          providerId: o.orgId,
          provider: o.sellerName,
          endpoint: o.endpointUrl,
        })),
      }),
    ),
  );
  app.post(
    "/v1/guardian/workspaces/:workspaceId/allocations",
    route((org, req, res) => {
      const b = z
        .object({
          toWorkspaceId: z.string().min(1).max(100),
          amountUsdc: amount,
          idempotencyKey: key,
        })
        .strict()
        .parse(req.body);
      return res.json({
        allocation: allocateWorkspace(
          org.id,
          String(req.params.workspaceId),
          b.toWorkspaceId,
          b.amountUsdc,
          b.idempotencyKey,
        ),
      });
    }, true),
  );
  app.get(
    "/v1/guardian/workspaces/:workspaceId/allocations",
    route((org, req, res) => {
      const w = findWorkspace(org.id, String(req.params.workspaceId));
      return res.json({
        allocations: commerceDatabase()
          .prepare(
            "SELECT * FROM abi_workspace_allocations WHERE org_id=? AND (from_id=? OR to_id=?) ORDER BY created_at DESC LIMIT 100",
          )
          .all(org.id, w.id, w.id)
          .map((row) => allocationView(row as Record<string, string | number | null>)),
      });
    }),
  );
  app.post(
    "/v1/guardian/workspaces/:workspaceId/seller",
    route((org, req, res) => {
      const user = currentUser(req);
      if (
        !user ||
        !user.user.emailVerifiedAt ||
        store.getMembership(user.user.id, org.id)?.role !== "owner"
      )
        throw new WorkspaceError(
          "OWNER_SESSION_REQUIRED",
          "Sign in as the account owner to enable selling.",
          403,
        );
      const w = findWorkspace(org.id, String(req.params.workspaceId));
      const partnerToken = parseCookies(req)[PARTNER_SESSION_COOKIE];
      const existing = partnerToken ? store.getPartnerBySessionToken(partnerToken) : undefined;
      const b = z
        .object({ linkExisting: z.boolean().default(false) })
        .strict()
        .parse(req.body);
      if (b.linkExisting && !existing)
        throw new WorkspaceError(
          "SELLER_SESSION_REQUIRED",
          "Sign in to the existing seller account in this browser before linking it.",
          403,
        );
      commerceDatabase().transaction(() => {
        if (w.seller_org_id) return;
        const sellerOrg = b.linkExisting
          ? store.getOrg(existing!.account.orgId)!
          : store.createOrg(`${w.name} seller`, 0n, { kind: "seller" });
        if (
          commerceDatabase()
            .prepare("SELECT 1 FROM abi_workspaces WHERE seller_org_id=?")
            .get(sellerOrg.id)
        )
          throw new WorkspaceError(
            "SELLER_ALREADY_LINKED",
            "That seller is already associated with a workspace.",
          );
        commerceDatabase()
          .prepare("UPDATE abi_workspaces SET seller_org_id=? WHERE id=? AND org_id=?")
          .run(sellerOrg.id, w.id, org.id);
      })();
      return res.json({ workspace: viewWorkspace(org.id, String(w.id)) });
    }, true),
  );
  app.post(
    "/v1/guardian/workspaces/:workspaceId/members",
    route((org, req, res) => {
      const b = z
        .object({
          userId: z.string().min(1).max(100),
          enabled: z.boolean(),
          role: z.enum(["approver", "viewer"]).optional(),
          maxApproveUsdc: amount.nullable().optional(),
        })
        .strict()
        .parse(req.body);
      res.json(setWorkspaceMember(org.id, String(req.params.workspaceId), b));
    }, true),
  );
  app.get(
    "/v1/guardian/workspaces/:workspaceId/governance",
    route(
      (org, req, res) => res.json(workspaceGovernance(org.id, String(req.params.workspaceId))),
      true,
    ),
  );
  app.put(
    "/v1/guardian/workspaces/:workspaceId/governance",
    route((org, req, res) => {
      const b = z
        .object({ approvalQuorum: z.number().int().min(1).max(5) })
        .strict()
        .parse(req.body);
      res.json(saveWorkspaceGovernance(org.id, String(req.params.workspaceId), b.approvalQuorum));
    }, true),
  );
  app.get(
    "/v1/guardian/workspaces/:workspaceId/saved-vendors",
    route((org, req, res) => {
      findWorkspace(org.id, String(req.params.workspaceId));
      res.json({
        vendors: commerceDatabase()
          .prepare(
            "SELECT vendor_id AS id,name,category FROM abi_workspace_saved_vendors WHERE workspace_id=? ORDER BY name",
          )
          .all(String(req.params.workspaceId)),
      });
    }),
  );
  app.put(
    "/v1/guardian/workspaces/:workspaceId/saved-vendors",
    route((org, req, res) => {
      const b = z
        .object({
          id: z.string().min(1).max(100),
          name: z.string().min(1).max(200),
          category: z.string().max(100),
          saved: z.boolean(),
        })
        .strict()
        .parse(req.body);
      const w = findWorkspace(org.id, String(req.params.workspaceId));
      if (b.saved)
        commerceDatabase()
          .prepare(
            "INSERT INTO abi_workspace_saved_vendors(workspace_id,vendor_id,name,category,created_at) VALUES (?,?,?,?,?) ON CONFLICT(workspace_id,vendor_id) DO UPDATE SET name=excluded.name,category=excluded.category",
          )
          .run(w.id, b.id, b.name, b.category, new Date().toISOString());
      else
        commerceDatabase()
          .prepare("DELETE FROM abi_workspace_saved_vendors WHERE workspace_id=? AND vendor_id=?")
          .run(w.id, b.id);
      res.json({ ok: true });
    }, true),
  );
  app.get(
    "/v1/guardian/account/treasury",
    route(async (org, req, res) => {
      const me = currentUser(req);
      if (!me) return res.status(401).json({ error: { code: "HUMAN_SESSION_REQUIRED" } });
      const q = z
        .object({ assetId: z.enum(["base:usdc", "ethereum:usdc"]) })
        .strict()
        .parse(req.query);
      res.setHeader("Cache-Control", "no-store");
      res.json(await accountTreasuryView(org.id, me.user.id, q.assetId));
    }, true),
  );
  app.post(
    "/v1/guardian/account/treasury/allocations",
    route(async (org, req, res) => {
      const me = currentUser(req);
      if (!me) return res.status(401).json({ error: { code: "HUMAN_SESSION_REQUIRED" } });
      const b = z
        .object({
          assetId: z.enum(["base:usdc", "ethereum:usdc"]),
          workspaceId: z.string().min(1).max(100),
          amountUsdc: amount,
          direction: z.enum(["allocate", "return"]),
          idempotencyKey: key,
        })
        .strict()
        .parse(req.body);
      res.json(await allocateAccountTreasury(org.id, me.user.id, b));
    }, true),
  );
  app.get("/v1/agent/context", (req, res) => {
    const auth = deps.authAgent(req);
    if (!auth) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
    if (!auth.scopes.includes("read"))
      return res.status(403).json({ error: { code: "INSUFFICIENT_SCOPE" } });
    const w = workspaceForAgent(auth.agentId);
    if (!w)
      return res.status(409).json({
        error: {
          code: "WORKSPACE_CONNECTION_REQUIRED",
          message: "Ask the owner to create a card connection.",
        },
      });
    commerceDatabase()
      .prepare("UPDATE abi_workspace_connections SET verified_at=? WHERE agent_id=?")
      .run(new Date().toISOString(), auth.agentId);
    res.json({
      workspace: viewWorkspace(auth.orgId, String(w.id)),
      agentId: auth.agentId,
      scopes: auth.scopes,
      verified: true,
      network: process.env.CHAIN ?? "base-sepolia",
      capabilities: {
        read: true,
        pay: auth.scopes.includes("pay"),
        reallocate: false,
        manageKeys: false,
        hostedMcp: "testnet-only",
      },
    });
  });
  app.get("/v1/agent/wallets", (req, res) => {
    const auth = deps.authAgent(req);
    if (!auth || !auth.scopes.includes("read"))
      return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
    const linked = commerceDatabase()
      .prepare("SELECT parent_session_id FROM abi_key_wallet_grants WHERE session_id=?")
      .get(auth.sessionId ?? "") as { parent_session_id: string } | undefined;
    const rows = linked
      ? (commerceDatabase()
          .prepare("SELECT workspace_id FROM abi_key_wallet_grants WHERE parent_session_id=?")
          .all(linked.parent_session_id) as { workspace_id: string }[])
      : [];
    const workspace = workspaceForAgent(auth.agentId);
    return res.json({
      wallets: (rows.length
        ? rows.map((r) => r.workspace_id)
        : workspace
          ? [String(workspace.id)]
          : []
      ).map((id) => {
        const w = findWorkspace(auth.orgId, id);
        return { id, name: w.name, cardId: w.card_id };
      }),
    });
  });
  const agentRoute =
    (
      scope: string,
      handler: (
        auth: NonNullable<ReturnType<typeof deps.authAgent>>,
        req: express.Request,
        res: express.Response,
      ) => unknown,
    ): express.RequestHandler =>
    (req, res, next) => {
      try {
        const auth = deps.authAgent(req);
        if (!auth) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
        if (!auth.sessionId || !auth.scopes.includes(scope))
          return res.status(403).json({ error: { code: "INSUFFICIENT_SCOPE" } });
        return handler(auth, req, res);
      } catch (e) {
        if (e instanceof WorkspaceError)
          return res.status(e.status).json({ error: { code: e.code, message: e.message } });
        next(e);
      }
    };
  app.post(
    "/v1/agent/wallets",
    agentRoute("wallets:create", (auth, req, res) => {
      const b = z
        .object({ name: z.string().trim().min(1).max(80), idempotencyKey: key })
        .strict()
        .parse(req.body);
      // Creation never grants existing funds or raises any allowance. Access to
      // this new wallet still requires an owner-issued key grant.
      return res.status(201).json({
        workspace: createWorkspace(auth.orgId, b.name, `${auth.sessionId}:${b.idempotencyKey}`),
      });
    }),
  );
  app.patch(
    "/v1/agent/card",
    agentRoute("cards:manage", (auth, req, res) => {
      const b = z
        .object({ status: z.enum(["active", "frozen"]) })
        .strict()
        .parse(req.body);
      const w = workspaceForAgent(auth.agentId);
      if (!w) throw new WorkspaceError("WORKSPACE_CONNECTION_REQUIRED", "Connect a wallet first.");
      return res.json({ workspace: setCard(auth.orgId, String(w.id), b) });
    }),
  );
  app.post(
    "/v1/agent/key/:operation",
    agentRoute("keys:manage", (auth, req, res) => {
      const operation = z.enum(["rotate", "revoke"]).parse(req.params.operation);
      const parent = commerceDatabase()
        .prepare("SELECT parent_session_id FROM abi_key_wallet_grants WHERE session_id=?")
        .get(auth.sessionId) as { parent_session_id: string } | undefined;
      return res.json(
        changeWalletKey(auth.orgId, parent?.parent_session_id ?? auth.sessionId!, operation),
      );
    }),
  );
}
