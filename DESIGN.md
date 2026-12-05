---
name: Marketle amber and white glass
description: Approved Marketle amber and white palette, clear glass surfaces, and existing Inter layouts.
colors:
  canvas: "#fdfdfc"
  ink: "#292722"
  ink-secondary: "#615e56"
  surface: "#f4f4f4"
  field: "#ffffffd1"
  accent: "#e7aa23"
  accent-hover: "#d69913"
  border: "#e5e5e5"
  checklist: "#f1f1f1"
  nav-glass: "#fafafad9"
  dock-glass: "#fafafaa6"
  menu-glass: "#fafafae6"
  wallet-glass: "#ffffff52"
  wallet-ink: "#222832"
  wallet-token: "#ffffffb0"
typography:
  headline:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "28px"
    fontWeight: 500
    lineHeight: 1.2
    letterSpacing: "-0.025em"
  section:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "21px"
    fontWeight: 500
  body:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.45
  label:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
rounded:
  control: "6px"
  field: "7px"
  row: "12px"
  dialog: "16px"
  dock: "17px"
  wallet: "22px"
spacing:
  compact: "8px"
  row-gap: "12px"
  medium: "16px"
  row: "20px"
  large: "24px"
  overview-gap: "30px"
  wallet-gap: "34px"
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "8px 13px"
    height: "36px"
    typography: "{typography.label}"
  field:
    backgroundColor: "{colors.field}"
    textColor: "{colors.ink}"
    rounded: "{rounded.field}"
    height: "38px"
  wallet-card:
    backgroundColor: "{colors.wallet-glass}"
    textColor: "{colors.wallet-ink}"
    rounded: "{rounded.wallet}"
    padding: "27px 30px"
  content-row:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.row}"
---

# Design System: ABI liquid wallet and o11 console

## Authority and identity

The approved white/blue Inter console remains the shared world. The wallet authority is .impeccable/briefs/abi-liquid-wallet.md and the explicitly approved .impeccable/mocks/abi-wallet-refinement/wallet-liquid-glass.png with its approval JSON. wallet-mobile.png establishes stacking only; its smoked card is superseded by clear liquid glass. The prior o11 hybrid brief and overview study still govern shared console typography, chrome and opaque working materials. Generated figures are illustrative; use the actual ABI mark and factual API content. Public-home structure remains with shared typography/chrome adaptation. Earlier minimal-reference, navy-rail and beige/green directions remain superseded.

## Typography and color

Official Inter variable is self-hosted through next/font/local at weights 100–900, with SIL OFL in apps/web/src/app/fonts/OFL-Inter.txt. Body and controls use 400; headings use 500. The stack is --font-sans, Inter, system-ui, sans-serif. IBM Plex Mono remains self-hosted at 400/500 for code and credentials. No remote font dependency is needed.

Console body is 14px/1.45; page headings are 28px/1.2 with -0.025em tracking, sections 21px, subheadings 16px and controls generally 13px. Mobile page headings become 24px and sections 19px. Dialog fields use 16px on mobile. Paragraphs use 1.55 line-height. The frontmatter records the principal current roles; inherited components may retain more specific source values.

Use #fafafa ground, #262626 ink, #525252 secondary text, opaque #f4f4f4 content and #e5e5e5 fields. Checklist and workspace rows retain #f1f1f1. Blue #2878c9 marks primary actions, focus and caret; #1d67b1 is the accent-hover token. Neutral surfaces and understated separators provide structure. Category selection uses a dark underline and dark text on the same neutral background.

## Layout and materials

The desktop workspace has a 72px horizontal header and a centered floating five-destination dock. Content views reach 1120px; minimal task pages reach 1080px. At 760px, desktop links hide, the header is 62px, content has 20px side padding and 112px bottom clearance, and the dock fits within a 420px maximum and safe-area-aware bottom placement. The dock is also present on desktop. Preserve keyboard focus, aria-current, native form semantics, loading/error/empty states and reduced motion.

Overview uses two equal desktop columns with a 30px gap: setup checklist on the left, workspace row and clear liquid-glass card on the right. It stacks at 760px. Checklist rows are at least 84px on desktop and 66px on mobile. Agent rows follow beneath. The clear liquid-glass LiquidWalletCard replaces the charcoal/silver card in Overview and Wallet. Its semantic content uses the actual ABI ABMark, workspace name, USDC and network; decorative material and watermark are hidden from accessibility APIs. The full Overview card is a button opening Wallet. It has no card number or card-network branding.

Wallet uses a 1fr / 1.06fr summary grid with a 34px gap: card left, real balance rows and Receive/Allocate/Move actions right. Allocations and actual activity follow below. At 760px it stacks with a 30px gap; the three balance metrics share one opaque gray strip. Allocation/activity rows wrap, preserving usable controls and readable amounts.

Content, provider rows, seller forms and spending controls are opaque. The current console material refinement extends restrained glass to checklist rows, task panels, fields and popovers while retaining the layout. Header glass uses #fafafad9 with 24px blur; the dock uses #fafafaa6 with 28px blur, white inset highlights and a subtle shadow. Account menus use #fafafae6 and 28px blur. Reduced-transparency preferences make the designated navigation surfaces opaque. Dialogs use opaque #fafafa, bounded viewport height, internal scrolling and an overlay; they are not glass content cards.

The seller listing editor is a focused page within Inventory, up to 860px wide. Detail fields use two columns on desktop and one on mobile; repeated endpoint groups use the opaque surface-2 token. Secondary actions are neutral with dark text, and Save is the primary blue action. Form/abi.yaml are adjacent format choices; code stays monospace. Controls have 44px minimum targets, required markers stay grouped with labels, validation focuses an alert summary, and errors retain entered data. The listing file describes a service; it does not visually imply that authentication credentials or monthly billing have been configured.

## Liquid-glass wallet component

The wallet uses transparent CSS optical-glass layers rather than the former metallic-looking image material. A clear white wash, 20px backdrop blur with 125% saturation, thin inset highlights and soft diagonal reflections define the surface. The card uses the standard ID-1 bank-card ratio, 85.60 / 53.98 (approximately 1.586), with a 460px maximum width and 22px corners; text remains semantic above the material. Use the wallet tokens in frontmatter. Desktop padding is 27px 30px; mobile uses 22px 23px. Layered, softly offset shadows ground the glass without a thick chrome rim. Brand text uses 17px/500 and 0.16em tracking, stepping to 15px/0.12em on mobile. The actual ABI watermark has final opacity 0.07. The original image asset is retained as historical material and is no longer rendered by the component.

Mouse movement updates only a subtle radial highlight. Hover-capable devices with no reduced-motion preference lift an interactive card by 2px and adjust its shadow, using 220ms ease-out. Reduced motion disables transitions and pointer tracking; touch has no pointer-follow effect. Keyboard focus uses a visible 3px blue outline with 7px offset. Working rows and confirmation/action dialogs stay opaque.

## Navigation and workspaces

Agent-connection actions on the homepage hero and Overview checklist include the shared Codex, Claude and Cursor cluster: a triangular group of white circles, with Claude above Codex and Cursor, containing the self-hosted symbols. It is decorative and preserves the actions' accessible text and destinations. This cluster supplements the homepage provider-logo strip.

The public homepage includes a slim provider-logo band below the hero, replacing the earlier proposed blue connection panel. Self-hosted SVG symbols and wordmarks identify OpenAI/ChatGPT, Claude Code, Codex CLI, GitHub Copilot, Gemini CLI and Cursor. Links lead to Connect and MCP/API setup documentation. Logos indicate configurable protocol-compatible clients, not partnerships or completed live-payment testing. The strip moves slowly, pauses on hover/focus, hides its duplicate from assistive technology, and becomes a static wrapping list with reduced motion. Assets and license provenance are in public/agent-logos. Console navigation uses matching outline icons alongside its labels: a house for Overview, storefront for Marketplace, triangular agent-logo cluster for Connect, payment card for Billing and gear for Settings. The dock shares these icons, and the current destination's icon is blue.

Buyer navigation is Overview, Marketplace, Connect, Billing and Settings. Seller navigation is Overview, Inventory, Connect, Payouts and Settings. Wallet replaces Treasury’s presentation and is reached through the full Overview card or Wallet details; its internal treasury identifier remains compatible. The buyer header removes Sell on ABI, while the account menu retains seller entry. There is no More menu or standalone ledger/webhook destination. Existing financial, settlement, audit and Cash/analytics code remains internally available, without a standalone wallet analytics tab. The interface is pinned light; the nonfunctional Theme menu has been removed.

Marketplace provides provider/product segmentation, search, category tabs and understated provider/result rows from published inventory. Tools & APIs, Software and Physical goods have equal prominence. There is no Demo/Live selector; the Purchases tab owns order content. Catalog result images are 52px squares in the current console, and provider rows use opaque #f4f4f4 with 12px corners. Never substitute invented vendors or study balances for actual data.

Connect centers setup and scoped-key administration. Creation opens a dialog; secrets have one-time delivery, replacement and revocation retain existing controls, and secrets must not persist in localStorage. New keys omit x402BudgetUsdc and inherit the agent’s existing allowance, spending limits and approval controls. Read access is the default; pay requires explicit selection. Existing key-specific caps remain displayed and enforced. Fields use neutral fills, 7px corners and visible blue focus. Principal console buttons use 6px corners and a 36px minimum height; dialog actions use at least 38px. Disabled controls remain visibly unavailable.

Billing separates Overview and Spending limits. Limits use UTC calendar day/week/month windows, a shared workspace cap or a total window expiring within 90 days, per-purchase controls, approval rules and recurring-purchase opt-out. Editing a total window preserves its original start time. Existing daily limits and agent budgets remain in force. Connected-service write actions are explicitly unavailable rather than enabled decorative switches.

Seller overview, inventory, connection, payout and settings surfaces share the same typography and opaque materials. Seller authentication ends a session only on a definitive 401. Network/429/5xx and malformed-response errors retain the session and provide recovery. Buyer/seller identity realms, verification and MFA remain separate and enforced.

Wallet exposes verified Receive, allocation, internal Move and source-backed pending/recent activity. Unknown amounts show explicit unavailable states. Totals use organization availability, department/shared allocations and actual held balances without double-counting agent aliases. A failed or malformed receiving-profile refresh clears prior receiving details. Move opens a review before POST; opening Allocate from a department/shared row preserves that selected destination. Settings → Security and recovery hosts custody recovery with a confirmation for each operation. Preserve existing approval, read-only and server-policy checks.

## Financial truth and evidence

USD card credits and Base Sepolia USDC settlement remain distinct. Card funding, saved-card and auto-top-up actions stay gated until operator configuration and usage/refund policy are ready. Checkout redirects do not establish credits; no USD consumption or fiat-to-USDC conversion is implemented. The interface and study do not prove live funding, purchases, shipping or fulfillment.

This document records current source and approved direction. It does not certify rendering or deployment. The fresh liquid-wallet finish verdict is ship following both requested source corrections. A bounded browser confirmation batch refreshed 14 screenshots and report.json; synthetic checks cover malformed successful responses and 503 failures clearing receiving details, plus second-department/shared allocation destinations. The final build passes; lint reports zero errors and eight baseline warnings. This evidence establishes the reviewed interface and bounded fixture behavior, without establishing a production release or live financial operations. Launcher/detector/phase/spec automation is unavailable. Prior revision reviews and synthetic fixtures establish only their bounded evidence.

Sources: apps/web/src/app/reference-console.css (loaded after minimal-workspace.css), app/layout.tsx, lib/studio-nav.tsx, lib/minimal-workspace.tsx, lib/spending-limits.tsx, lib/seller-session.ts lib/liquid-wallet-card.tsx, lib/wallet-workspace.tsx, lib/wallet-summary.ts, lib/wallet-receive-validation.ts, lib/treasury-view.tsx, lib/settings-view.tsx and app/liquid-wallet.css. Inherited layout and state rules remain in minimal-workspace.css, globals.css and console-studio.css.

Liquid-wallet evidence: .impeccable/review/liquid-wallet/report.json and 14 captures (overview, wallet, receive, allocate, move-review, payment-key and recovery-review at 1440px/390px). Artifacts are local and ignored, not committed. Browser script/log: /tmp/abi-wallet-browser.cjs and /tmp/abi-wallet-browser-final.log. Final build: /tmp/abi-wallet-review-build.log. Test logs: /tmp/abi-wallet-payment-tests2.log (20 cases), /tmp/abi-wallet-web-tests.log (156 cases), /tmp/abi-wallet-receive-tests.log (2 new cases). These source/test records do not establish a production release.

## Settings and purchased resources

Settings retains Workspace profile, Merchants, Team & quorum, Security and Compliance. Connect agent opens the actual Connect destination instead of an embedded legacy guide. Go live, Organization controls, Notifications & console, Webhooks, AI & data, Danger zone and the treasury approval threshold are removed from this surface. Team quorum and all server policy and settlement enforcement remain unchanged. A compact navigation column and neutral form surfaces follow the shared console palette; mobile uses a horizontally scrolling section navigator with an animated selection marker.

Marketplace Resources is an internal tab with reloadable query state, not a documentation link. It lists paid or escrow-held nonphysical order items; access remains pending until the item is paid and delivered. The owner-authenticated delivery endpoint supplies content only after an explicit Open action. Content is rendered as text in an opaque dialog and can be copied or downloaded without initiating another payment. Refunded, unpaid, denied and physical items are not resources. Loading, failed refresh, empty and pending-delivery states remain explicit. No new seller API credentials or subscriptions are fabricated.

Assistant operates within the approved white/blue world: unboxed assistant responses, right-aligned opaque-gray user messages, a quiet bounded composer and a responsive side panel. Content remains opaque; no new glass-card treatment is introduced. Panel/menu entrances use ease-out and trigger origins, exits run 20% shorter, pressed buttons scale to 0.97 without tweening while held, toggle knobs stretch by 12%, and short row staggers cap at 120ms. Reduced-motion removes spatial movement. The full conversation height reserves room for persistent navigation, including viewport changes. Browser fixtures at 1440px/390px verify interaction plumbing only; they do not establish a real model or payment.

Workspace controls retain the approved Inter white/blue/opaque-gray content and glass card. The Overview summary is the only global wallet picker: a custom searchable glass popover, wallet rows, selected check and Create wallet. It uses a 200ms trigger-origin entrance and 160ms exit; reduced motion removes movement. Desktop and mobile use the same authored control rather than a native select. Connect has Setup and API keys views, with MCP/terminal instructions and a one-time key dialog that selects one or several wallet/card pairs without switching the active workspace. Optional permissions explain their actual bounds. Billing Spending limits lists wallets and lets the user choose a wallet, UTC period and published provider tools in layered custom menus. Working content stays opaque gray; menus retain the restrained glass treatment. Wallet presents available/held funds separately from remaining card permission; allocation keeps its review step and shared receipt. Mobile retains the existing dock and stacked layout. See docs/wallet-access.md for enforced permission and service-selection behavior.

## Social sign-in and private files

Google/GitHub actions use full-width neutral 44px buttons in the existing buyer/seller sign-in composition. Provider availability is real server configuration. The PKCE completion page uses the shared light canvas, actual ABI name, a single narrow task column, explicit Terms/link/MFA states and readable errors. Settings Private files uses existing opaque content rows, upload/download/delete icons, inline deletion confirmation and truthful disconnected/loading/empty/error states. Identity/session tokens are not UI content. Desktop/mobile captures are bounded verification of presentation and request plumbing, not evidence of completed provider consent or live storage authorization.

The Privy trial appears as an opaque #f4f4f4 section in Wallet, with a wallet icon, a Base Sepolia label, a wrapping monospace public address, explicit test-only ownership copy and Create/Verify/Refresh actions. It reuses existing controls and responsive wrapping. Errors remain visible and successful proof verification says no payment occurred. It does not replace the liquid-glass card or merge trial assets into financial balances.

Wallet currencies opens from the existing liquid-glass card into the standard bounded dialog. The custom keyboard-accessible selector labels both currency and network (ETH/USDC, Base/Ethereum); opaque neutral surfaces and restrained icons distinguish network details and ownership status. Mainnet preparation states never imply spendable funds or an available receiving address. Testnet provider diagnostics sit in a collapsed secondary disclosure.

## Account treasury and workspace controls

Preserve the existing Inter, #fafafa canvas, opaque neutral working surfaces and restrained blue controls. Console navigation and the floating dock adopt fully rounded ends with restrained translucent glass; content and financial dialogs remain opaque. Billing uses the existing tab treatment with a bounded horizontal scroller on mobile. Existing policy editor, invoices and approval components retain their current visual identity. Treasury allocations and team rows reuse current section, form and button styles; no alternative dashboard theme or new brand language is introduced. Mainnet allocations, testnet agent allowance, external on-chain transfers and USD credits carry explicit distinct labels.

## Card experience refinement — 19 November 2026

The workspace card opens Access keys, Settings and Activity using the existing ABI material, typography and palette. Settings contains the existing enforced spending limits, services, recurring permission and freeze control; the previous full policy editor is no longer exposed in Billing. Billing is the only funding surface and retains Overview (account treasury and allocations), Transactions and owner-only Workspace team. Allocation fields use the shared accessible custom select. Settings navigation uses a moving selection marker, keyboard navigation and reduced-motion support. Mobile keeps navigation scrollable within its own bounds. Remove the added saved-vendor strip and historical recovery panels from the public console; preserve underlying addresses, assets and enforcement. Product image errors render a neutral fallback; vendor tiles retain neutral surfaces.

## Warm silver console refinement — 19 November 2026

This user-directed refinement supersedes the earlier opaque-only content restriction for authenticated buyer and seller consoles. Retain Inter, the ABI card, existing page geometry and blue primary actions. Use pearl #f5f4f1, charcoal #292b2d, secondary #555854 and muted champagne-grey #796a50 for small neutral symbols and settings selection. White glass working surfaces use 64% white, 20px backdrop blur, an inset optical highlight and soft offset shadow over a static, low-contrast silver/champagne ground. Financial dialogs remain 96% opaque; readable fields and text take precedence over translucency. No new red or purple palette is introduced. Scope the material to .studio-console; preserve public landing-page design.

Overview separates the real workspace picker from the card by 24px desktop / 22px mobile. Billing Overview restores its original balances, Add credits, Auto top-up, Payment method and Funding activity order even when card funding is unavailable; disabled actions and actual capability notices remain. Crypto deposits and existing allocations are appended as an additional section. Settings removes Private files and Merchants; underlying storage and seller services remain untouched.

Shared navigation resets the content scroll on a destination change. Remove the old 520ms whole-page entrance; keep 200ms trigger-origin dropdown entrances, 160ms exits, the settings selection marker and brief content-state transitions. Reduced motion disables motion, and reduced transparency makes glass surfaces opaque. Source: app/console-material.css, lib/studio-nav.tsx and the existing card-experience / interaction-motion layers.

## Deposit and Settings reference refinement — 19 November 2026

Billing's compact Overview / Transactions / Workspace team strip now sizes to its buttons, including 320px mobile widths. Activity and transaction entries are continuous transparent rows with separators, Inter labels and explicit spacing; remove the former glass treatment from these entries to prevent split-looking white panels. Transaction search has a 26px separation from results.

Settings now follows the user's o11 screenshot layout: Account / Team tabs at the top, a compact account-section navigation row, then unboxed forms with clear section rules. This supersedes the earlier Settings sidebar. Retain ABI's real account, profile, security, compliance and approval capabilities and the current font family; do not invent notification preferences or editable user fields. Tab changes reset the section scroll after rendering.

Crypto receiving follows the official Kraken / Crypto.com asset → network → address/QR pattern with ABI's current palette. See docs/deposit-ui-references.md for the inspected sources and exact verification limits. QR pixels are generated locally from the current verified address; loading and failed selection changes hide both QR and copy controls. Financial transfer behavior is unchanged.

The Overview wallet pocket uses the user-requested brown leather material: locally
bundled ambientCG Leather 028 grain (CC0), inset saddle stitching, dark finished
edges and a warm stamped ABI mark. The pocket front slides down as one unit with
its mark; tucked cards rise. Workspace cards keep their optical-glass material.

The Overview leather wallet returns to its compact 300px proportions on desktop
and mobile. The tucked card colors, nearest the add button first, are red, green,
yellow and blue. Opening the pocket reveals the smooth, scrollbar-free workspace
carousel beneath the checklist on the left. The selected workspace’s Access keys,
Settings and Activity tabs sit beneath the wallet on the right, reusing the existing
scoped-key creation, spending limits, purchase controls and card status components.
Selecting a card keeps the user in Overview and updates the adjacent controls.

Overview refinement: the selected card and detail tabs share the same desktop grid
row. The Overview card retains its glass material, watermark and USDC token only;
repeated workspace, vault, network and balance captions are removed. A compact
anchored workspace picker combines selection and creation. Embedded keys show the
newest active key, with an explicit expansion for other active keys; expired and
revoked keys remain available in the full Connect management surface. Billing's
Account treasury includes compact asset/network receiving controls, verified QR and
copy address, plus an external Send action. Card payment and allocation occupy the
next row. Social has account lookup, contact requests, Accept/Decline and per-contact
Send; receiving-code entry and mixed external transfer navigation are removed.

## Familiar console controls — 3 December 2026

User-directed rule for future UI work: reference real products and established component patterns before implementing controls; record sources and rationale. Compact neutral menus and conventional payment forms take precedence over bespoke UI styling. See docs/console-pattern-references.md. Workspace selection uses the existing Radix/cmdk search-and-checkmark pattern, with a separate compact create step. Treasury receiving opens only from Top up; external and contact Send share an opaque, compact form and existing review/confirmation behavior. Preserve relevant asset/network/testnet information at transaction entry and review. Overview cards alone gain explicitly requested faint red/green/yellow/blue tints and bounded pointer tilt, with reduced-motion and touch fallbacks.

## Compact silver console — 4 December 2026

The user restored the original light silver background. The warm-silver canvas, restrained blue actions and existing white glass remain the colour authority. Annotation 2's compact workspace command menu supplies the structural reference across forms, contact rows, treasury, allocations and Compliance: 6–10px control/surface radii, 13px labels, neutral selected rows and separators. Preserve Inter, real ABI marks, leather wallet and tinted cards. Public marketing layout and content remain outside this console refinement.

Financial dialogs are bounded to 400px, with compact field spacing and readable asset/network details. Preserve opaque financial working surfaces and the existing reduced-motion/transparency preferences. Social's headless Send controller has no rendered box. Existing owner member rows show a read-only Owner label rather than a role selector; other role management and server ownership protections are preserved. Failed transfer-profile loads offer a clear retry and disable Review until a profile loads; existing confirmation and uncertain-transfer handling are preserved. See src/app/console-compact.css.


## Marketle amber & white — 5 December 2026

The user selected the middle Amber & white study and explicitly extended liquid glass to the landing page. Preserve existing layout, Inter typography, navigation, receipt, workspace structure and all financial behavior. White canvas `#fdfdfc`, charcoal `#292722`, muted text `#615e56`, amber actions `#e7aa23` with charcoal labels, hover `#d69913`, darker amber links/focus `#805500`, selected surface `#fff3ce`. No purple/lavender interface. Original third-party logos, semantic success/error colors and workspace card artwork are not recolored.

Shared theme authority is `apps/web/src/app/marketle-amber.css`, imported last in the root layout; legacy literal blue accents now reference Marketle tokens. Navigation/dock use white at 70–72% with backdrop blur applied directly to the optical plane, never the fixed dock’s shell ancestor; ordinary panels use white at 68%, inputs 82%, and financial dialogs opaque white for readability. Receipt remains white paper. Respect reduced transparency and retain a solid fallback. Gold/amber never carries white button text or low-contrast financial text.

The supplied Marketle logo artwork must not be reconstructed or recolored. Its original PNG is not accessible in this Cloud workspace (the supplied path belongs to the user's computer). The existing logo assets remain until the original file can be cropped exactly; the generated concept boards are not production logo sources.
