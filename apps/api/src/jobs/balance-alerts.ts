import { parseUsdcToMicro } from "@policyvault/common";
import { store } from "../store.js";
import { readNotificationPreferences } from "../notification-preferences.js";
import { ensureWorkspaces, viewWorkspace } from "../workspaces.js";
import { recordNotification } from "../notifications.js";
/** Uses confirmed ledger capacity; no fabricated prices or cross-network wallet totals. */
export function runBalanceAlerts(): void {
  for (const orgId of store.listOrgIds()) {
    const prefs = readNotificationPreferences(store.getNotificationPreferences(orgId));
    if (!Object.keys(prefs.wallets).length) continue;
    for (const w of ensureWorkspaces(orgId)) {
      const id = String(w.id),
        alert = prefs.wallets[id];
      if (!prefs.balanceAlerts || !alert?.enabled) {
        store.transitionBalanceAlert(orgId, id, false);
        continue;
      }
      const available = viewWorkspace(orgId, id).balance.availableUsdc;
      const below = parseUsdcToMicro(available) < parseUsdcToMicro(alert.thresholdUsdc);
      if (store.transitionBalanceAlert(orgId, id, below))
        recordNotification(orgId, "balance.low", {
          workspaceId: id,
          title: `Low balance · ${w.name}`,
          body: `${available} USDC available; your alert threshold is ${alert.thresholdUsdc} USDC.`,
        });
    }
  }
}
