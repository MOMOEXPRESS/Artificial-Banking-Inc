# Account settings and notification release

The console uses Account, Team and Compliance tabs. Account profile edits update the signed-in ABI user, not the organization or Supabase identity email. Avatars are browser-cropped PNGs with server size, signature and dimension checks. Existing password, MFA, session, organization and KYC/KYA controls remain available.

Team invitations are email-bound, expire after seven days and can be revoked. Personal-link delivery does not send email. Owner retains billing and ownership. Admin manages account people and workspace/card setup, but cannot grant ownership, legacy approval roles, payment-approval access, billing, custody recovery or governance. Member sees explicitly shared workspaces and cannot administer the account; scoped agent keys and existing payment controls still govern agent execution. Legacy Approver and Viewer grants are preserved. At least one owner must remain. Accepting a stale invite never overwrites an existing membership.

The notification bell pages by server cursor, supports all/unread filtering and confirms read mutations before changing the UI. Sign-ins (including Supabase exchanges), new keys/agents/cards and verified card funding outcomes are recorded. Notification emails remain account-wide: the existing explicit recipient or account owner, subject to delivery configuration and existing email opt-out/rate limits. No claim of email delivery is made from a UI toggle alone. Product update preference is stored; this release does not send a product-update campaign.

Low-balance thresholds compare confirmed available workspace ledger USDC, including the default treasury allocation. A durable latch emits on entering the low state and rearms after recovery or opt-out. No cross-chain price conversion or real-money activity is introduced. The preview remains testnet-only.

## OAuth configuration verification

Production `/auth/start` correctly requests the production `/auth/callback` for both Google and GitHub. A controlled invalid verification request with that same redirect fell back to `http://localhost:3000`, indicating that the production callback is not accepted by Supabase redirect configuration. The connected Supabase tools do not expose Auth configuration updates. The user subsequently saved the configuration in Supabase, and the same controlled probe then returned to the production `/auth/callback` instead of localhost.

The production Authentication URL Configuration should retain Site URL `https://artificial-banking-inc-web.vercel.app` and include `https://artificial-banking-inc-web.vercel.app/auth/callback` in Redirect URLs. Preserve development entries still in use. Recheck both providers with an actual user-controlled sign-in after configuration; public redirect probes are not proof of a completed authenticated login.

## Verification

- Desktop/mobile real-component fixtures (1440, 390, 320 pixels): profile save, password controls, team invitation dialog, notification paging through 75 items, 38 unread items, mark all read; no page errors or horizontal overflow. Fixtures removed before release.
- API tests cover personal-profile identity and CSRF, last-owner protection, Admin privilege restrictions, recipient-bound link invitations, preference validation, durable low-balance transitions and idempotent card-creation notifications.
- Web/API/Worker type checks, existing web tests, Worker unit tests, local Worker flow verification and Worker bundle dry-run.
- No real invitation emails, real deposits or purchases were made for verification.
