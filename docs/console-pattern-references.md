# Console interaction references — 3 December 2026

## Required design approach

For future ABI UI changes, consult real product examples or established component patterns before implementation. Preserve ABI typography and materials; prefer familiar task controls, compact menus, neutral inactive rows, clear selection, and restrained corner radii. Record the sources and the mapping to the requested feature. Bespoke motion/material effects are limited to explicitly requested surfaces, currently the workspace glass cards and leather wallet. Do not copy another product's branding or unsupported financial capabilities.

## References inspected

- Vercel's [dashboard navigation](https://vercel.com/changelog/new-dashboard-navigation-available) and [project management](https://vercel.com/docs/projects/managing-projects): workspace/team selection remains a compact navigation operation.
- shadcn/ui's [Popover + Command combobox](https://v3.shadcn.com/docs/components/combobox): searchable options, keyboard selection, current-selection checkmark. ABI uses its existing Radix Popover and cmdk primitives. Create workspace is a secondary action, opening a short form within the same anchored menu; no blue inactive option rows or full-page creation surface.
- Coinbase's [receive flow](https://help.coinbase.com/en/coinbase/trading-and-funding/cryptocurrency-trading-pairs/steps-to-receive-crypto) and [send flow](https://help.coinbase.com/en-gb/coinbase/trading-and-funding/cryptocurrency-trading-pairs/steps-to-send-crypto): deliberate action entry, asset/network, QR/address for receiving; recipient/amount then preview/review and explicit confirmation for sending. ABI keeps its real supported asset and network, locally generated QR, server review token, idempotency/reconciliation and approval enforcement.

These are documented interaction references, not a pixel reproduction or a claim that private authenticated Coinbase/Vercel screens were inspected.

## Changes

Treasury summary shows balances and Top up/Send actions. Receiving is opened in an opaque, bounded dialog rather than permanently embedded. Redundant testnet subtitle is removed from the summary; asset/network/testnet information remains in the deposit, transfer and review contexts. Friend sends use the same dialog, prefilled from an actual ABI contact.

Overview cards cycle soft red, green, yellow and blue tints. Fine mouse pointers can tilt cards; pointer leave/cancel restores the resting state. Reduced-motion and touch avoid tilt. Scroll-track vertical padding and card gutters keep optical rims/shadows away from clip boundaries. The native horizontal scrolling and keyboard navigation remain.

## Connection audit

The hosted `/abi-api/mcp` implementation imports the official `@modelcontextprotocol/sdk` StreamableHTTPServerTransport and McpServer (installed SDK 1.32.2). The console's API keys are ABI-issued scoped credentials, not credentials or certification issued by the MCP project. This is a developer/testnet connector using explicit bearer headers and optional `x-abi-workspace`; it is not an implemented OAuth discovery/login integration for every MCP client. The private source package also contains a stdio server; no public ABI CLI installation is established by its package `bin` field.

The shown terminal example is curl against `/v1/agent/context`, so its heading is now “API · Terminal.” Removed literal diff-marker plus signs from the command. Do not put keys in URLs, chat or persistent browser storage. The existing legacy token-in-path MCP compatibility endpoint is not advertised by Connect.

Verification: 13 existing remote-MCP/workspace API cases passed, exercising official SDK initialization, tools/list, tool invocation, read-only payment-tool exclusion, multi-workspace grants, denied ungranted workspaces, rotation/revocation and one-time secrets. 185 frontend tests passed. Live unauthenticated curl requests to both MCP POST and agent/context GET returned the expected 401 application responses. An initial Python urllib probe was blocked by the upstream browser-signature rule (403/1010); normal curl reached the application. No production key was issued, no authenticated third-party-client setup was performed and no live payment occurred. Do not equate local fixture coverage with universal client compatibility or production financial certification.

## Charcoal extension — 4 December 2026

The user's annotation 2 is the primary interaction/style reference for the app-wide charcoal theme. Radix's [neutral colour roles](https://www.radix-ui.com/themes/docs/theme/color) provide the background, interactive surface, separator and readable-text hierarchy. This is a theme of existing buyer/seller functionality, not new financial capabilities or a replacement public homepage. Treasury, allocation, Social identity/search/contact rows and KYC/KYA/history reuse compact labels, controls and section rules. Owner membership rows use a static role label. Social's hidden transfer controller no longer creates an empty glass box.

Charcoal verification: browser fixtures covered 1440px, the annotated 652px width, 390px and 320px layouts for Overview/picker, treasury, Top up, Send/review, Social/contact Send, Team and Compliance (including the edit form and history). Owner role labels are static while a member role remains editable. Additional checks covered the seller shell, a failing transfer-profile request with disabled Review and retry, and the final Marketplace/Connect/Reports palette. All 185 frontend tests passed. Fixture responses are synthetic and no production funds or memberships were changed.
