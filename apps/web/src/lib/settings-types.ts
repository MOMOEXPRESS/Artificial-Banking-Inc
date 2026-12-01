export type Setup = {
  previewTestnet?: boolean;
  custody: string;
  network: string;
  settlement: string;
  telegram: boolean;
  rateLimitPerMin: number;
  approvalTtlMinutes: number;
  custodyModel?: string;
  managedCustodyProvider?: string | null;
  custodyDisclosure?: string;
  productionMode?: boolean;
  onchainMode?: boolean;
  vaultKeysEncryptedAtRest?: boolean;
  cdpApiKeyConfigured?: boolean;
  cdpWired?: boolean;
  note?: string;
};

export type Recon = {
  ok: boolean;
  accountsChecked: number;
  journalsReplayed: number;
  drift: unknown[];
};

export type SettingsViewProps = {
  setup: Setup | null;
  recon: Recon | null;
  prefs: { autoJump: boolean };
  savePrefs: (p: { autoJump: boolean }) => void;
  session: {
    mode?: "session" | "key";
    guardianKey: string;
    agentKeys: { agentId: string; name: string; key: string }[];
  };
  org: { org: { name: string; status: string }; vaultAddress: string } | null;
  metrics: { agents: number } | null;
  agents: { id: string; name: string }[];
  busy: boolean;
  act: (label: string, fn: () => Promise<string | void>) => Promise<void>;
  gFetch: (p: string, i?: RequestInit) => Promise<Response>;
  api: string;
  sellerUrl: string;
  actorRole?: "owner" | "admin" | "member" | "approver" | "viewer";
  initialSection?: string | null;
  onGoto?: (view: string) => void;
  /** Shared sign-out (lib/sign-out.ts), used by Account access in Organization profile. */
  onSignOut: (everywhere: boolean) => void;
};
