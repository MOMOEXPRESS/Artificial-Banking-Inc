# ABI console refinement

## Scope and authority

Ordinary refinement of the existing ABI visual world. Preserve self-hosted Inter, restrained blue actions, warm silver and charcoal glass, the actual ABI wordmark and existing agent-logo and companion-pet assets. The user restored the original warm-silver background, as recorded in `DESIGN.md`. Annotation 2 (compact workspace command menu) supplies density, neutral selection and separator patterns. Preserve the existing light silver canvas, white glass surfaces, product identity and opaque financial dialogs.

`PRODUCT.md`, `DESIGN.md` and `.impeccable/design.json` were inspected. The current authority is the Compact silver console section in `DESIGN.md`, the existing warm-silver tokens and `src/app/console-compact.css`.

## Implemented surface choices

- Homepage: existing marketplace heading, explanation and calls to action move into the request hero's left column, beside the illustrative request workbench. Retain the existing public-home assets and truthful demonstration boundary. The companion button stays transparent, without a circular background or shadow, during movement.
- Settings: Account, Team and Compliance share the incumbent typography and materials. Remove the legacy Account security/session and organisation panels and Team guardian UI components. Preserve backend security controls and stored records. Compliance uses the current theme and existing capabilities.
- Personal avatar: a successful saved-profile response updates the current session's user and the circular, cropped header avatar immediately through the profile-update event. Do not substitute workspace branding for a personal avatar.
- Scrolling: suppress vertical overscroll on the document and console scroll regions.
- Crypto deposits: keep current verified asset/network/address behavior and local QR rendering. Place compact Refresh and explorer actions together beneath the QR, with clearance from the assistant. Preserve address-copy access and explicit loading/unavailable states.
- Allocation: label source and destination as From and To, using the existing accessible custom selectors and reviewed internal-transfer flow.
- Transactions: continuous, readable ledger rows retain clear descriptions, dates, status and amounts at desktop and narrow widths.
- Reports: an owner-only account destination with Overview, Vendors, Transactions and Invoices views. Reuse the ABI header, floating dock, blue actions and warm neutral task surfaces. The Reports title has no added eyebrow. On mobile, vendor destinations, payment counts and amounts occupy separate positions; counts include an explicit payment/payments label. `FinancialReports` is keyed by `session.orgId`, resetting loaded records and local tab state when the account tenant changes; the narrow source recheck confirmed this lifecycle correction, with typecheck and production rebuild passing per the implementation handoff.

## Financial mechanisms and limits

Reports operate across the current account rather than the selected workspace. The API computes settled spending from recorded settlement attempts on supported USDC rails (`evm-usdc-transfer`, `x402-v2`, `mpp-evm`) with a recorded charged amount. Integer micro-USDC arithmetic is retained until formatting; policy allow decisions do not become spending. Unsupported or simulated settlements are excluded and their count is reported. Pending/under-review attempts remain separate.

Vendor spending groups by the recorded payment destination. The chart and daily-amount disclosure use the report's selected 7-, 30- or 90-day range. Recorded income sums invoices recorded as paid in that range; recorded result is that income less settled spending. Outstanding invoices use current sent/overdue records. Deposits and internal workspace allocations do not count as income or spending. These measures are account records, not a verified accounting profit-and-loss statement.

The API also returns recent account journal records; the Transactions view reuses the existing financial-activity component. Invoice creation saves a draft through the existing endpoint and does not send an invoice or mark payment received. Download produces an escaped HTML invoice record without payment instructions; vendor CSV export uses the report data. Loading, empty, unavailable and retry states remain visible. Owner access is enforced by the report route and frontend affordance.

Configured spending caps must satisfy daily ≤ weekly ≤ monthly, including the primary cap when its period participates. The common validator parses exact micro-USDC values. Before any mutation, the backend transaction merges partial period-limit updates with persisted caps and the existing or proposed primary cap, then rejects invalid combinations. The frontend applies the same order check and prevents an invalid save. Removing an additional cap does not remove other enforced limits.

The OAuth completion response initializes upstream session and CSRF Set-Cookie headers before NextResponse cookie mutation deletes the temporary identity cookies. This preserves application session/CSRF cookies through completion, strips upstream Domain attributes for the frontend host and retains no-store behavior. It does not establish a completed live provider-consent flow.

## Source checked

The documentation pass inspected the current implementation and relevant excerpts at:

- `apps/web/src/app/page.tsx`, `home-request.css`, `console-refinement.css` and `console/page.tsx`.
- `apps/web/src/lib/home-request.tsx`, `financial-reports.tsx`, `settings-view.tsx`, `account-profile-panel.tsx`, `wallet-limits.tsx` and `identity-cookies.ts`.
- `apps/web/src/app/api/identity/complete/route.ts`.
- `apps/api/src/financial-report.ts`, `workspaces.ts` and the report route in `index.ts`.
- `packages/common/src/index.ts`, including `spendingLimitOrderError`.

Related implementation locations supplied with the handoff are `apps/web/src/lib/financial-activity.tsx`, `crypto-deposit.tsx` and `preview-test-treasury.tsx`; they own readable activity, deposit controls and the preview allocation presentation respectively.

## Verification and review status

Browser evidence is under `/workspace/artifacts/console-refinement/`: home, settings-profile, settings-team, settings-compliance, avatar, billing, billing-deposit, allocation, reports, vendors, transactions, invoices, limits and pet-moving captures at 1440, 390 and 320 pixels. The documentation pass opened `reports-1440.png`, `vendors-320.png` and `billing-deposit-390.png`; it also inspected `browser-report.json` and `recapture-report.json`. The browser report records transparent pet computed styles, cleaned Settings, invoice-draft download and error recovery with no captured errors at each width. The recapture report identifies viewport-only mobile evidence.

Browser evidence uses synthetic network fixtures. Synthetic balances, counterparties and invoice records are verification data only and must never populate production accounts. This brief contains no real-account identifiers, secrets or financial values.

The final implementation handoff reports API tests 778 passing and worker tests 6 passing; the web production rebuild and 182 web tests also pass after the review fixes. Typechecks pass. Those checks were not rerun by the documentation pass. They establish bounded automated behavior, not live funding, settlement or release.

Final reviewer disposition: **ship**, limited to the verdict pass scoring the three material fixes. The reviewer scored all three **resolved**: remove the Reports eyebrow, separate mobile vendor count/amount with explicit payment labels, and group Refresh/explorer beneath the QR to clear the assistant. No regressions from these fixes were observed. The initial full review identified no other material changes; the verdict pass does not independently certify the entire surface. The final handoff reports all 45 captures valid after corrected lazy-loaded-logo and viewport recaptures. Detector tooling was unavailable; review was manual. This is interface-review evidence, not a deployment or live financial-operation claim.

## Pre-existing documentation drift

The existing sidecar still describes opaque-only working content, the earlier wallet image material and older card geometry, while later sections of `DESIGN.md` record the warm-silver glass refinement and current CSS wallet. `DESIGN.md` also retains historical navigation and Settings descriptions alongside newer refinements. These are pre-existing conflicts, reported without repair because this task authorizes a surface brief only.

Preservation hashes recorded before and after this brief:

- `DESIGN.md`: `c9268cbff5047f2e21d7a21f0f0d5fc45a521140f404e2c3984f506e4f88d3b4`
- `.impeccable/design.json`: `584758467c8139e3dfb115c17e1e30687853fff036967b718f4c06aad7d8c577`

## Team invitation delivery follow-up

The invitation dialog keeps its existing Account/Team styling and uses two independent native checkbox controls: Send email and Create a personal link. Either or both can be selected; selecting neither disables submission. Both choices create one invitation, and the emailed URL and personal URL redeem the same token. Changing the email, role or delivery clears the previous result so an old link is not presented for a new selection.

Email failures remain explicit even when link creation succeeds. Link-only requests never contact the provider. The API distinguishes not-requested, provider-accepted and failed email attempts, returns a provider receipt ID when available, and records receipt metadata without invitation tokens. Provider acceptance does not prove inbox delivery. ABI's own transactional email service sends these invitations; Supabase invitation settings are not involved. A verified Brevo sender is required when Brevo is selected, and Resend's test-domain address is rejected for that provider.

Verification uses a mocked provider behind real local HTTP routes and synthetic browser fixtures at 1440, 390 and 320 pixels. No real invitation emails were sent by those checks. Delivery to a real mailbox requires valid provider sender configuration and a specified test recipient.

## Delivery account completion — 4 December 2026

Preserve the restored light silver palette. Add conventional recipient/address fields above Notifications in Account settings. Use country-specific labels, editable manual addresses, optional configured suggestions and SMS verification with honest unavailable/error states. A compact persistent account-completion reminder links here; password/sign-out controls move after Notifications. Physical checkout uses saved verified delivery details, with server enforcement. Reference mapping and provider activation constraints are recorded in `docs/console-pattern-references.md` and `docs/delivery-profile.md`. No Circle integration or real-money activation is included.
