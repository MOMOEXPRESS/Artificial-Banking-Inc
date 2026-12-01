# ABI Assistant

The console's Ask ABI button opens a keyboard-accessible conversation panel without changing pages. The expand control opens the full conversation. Escape closes the panel and restores focus to its trigger. Desktop and mobile use the same authenticated backend. No microphone or background listening is installed.

## What works

- Existing durable organization-scoped conversation and explicit remember/recall/forget tools.
- Live marketplace search, product detail and comparison, account facts and spending explanations.
- Pending approval cards use the existing authenticated approval route. Typed chat cannot approve payments or borrow owner payment authority. Shopping leads to governed marketplace checkout.
- Enter sends; Shift+Enter inserts a line; composition input is respected. Failed sends retain the draft and attachments. History polling pauses while hidden and does not interrupt a send or force the user away from older messages.
- Organization changes remount both chat surfaces, discard draft credentials/attachments and load the new scope. No conversation or model key is stored in browser local storage.

The new account/workspace model is separately proposed in `account-workspace-plan-2026-11-09.md`. This release does not migrate financial tenancy; “workspace” chat scope currently follows the selected authenticated organization.

## Models and privacy

The local deterministic assistant remains available without a model. It is labeled **limited mode**; it is not presented as a connected reasoning model.

Assistant settings expose the existing owner-only per-organization model consent API. An owner can enable a configured platform model, connect their own OpenAI key, or keep data local. Credentials are encrypted by the existing server key-encryption service and never returned. No provider has been enabled for a real user by this change. A configured model and explicit owner consent are needed for model reasoning and attachment analysis.

The disclosure includes chat, notes, attachments and relevant account/financial context. Existing custom-compatible model configurations continue to work; the simple new-key control uses the OpenAI endpoint. Images require multimodal support in the selected model. Provider errors produce an explicit analysis-failed reply, never a fabricated image description.

## Attachments

Up to three images or UTF-8 text documents per message. Browser raster input: PNG/JPEG/WebP up to 5 MB, resized to at most 768px and re-encoded before sending. Text: TXT/MD/CSV/JSON up to 20 KB. PDF, Office, HTML, SVG, executable files and arbitrary remote URLs are not accepted.

The API applies strict schemas, bounded total size, media signature and canonical base64 checks before accepting attachments. It never fetches uploaded URLs or runs parsers for active documents. Files remain untrusted reference data in the model's user channel; they cannot extend system instructions or add payment tools. Text content is saved in the existing conversation; image bytes are used for the current model request and not persisted. Stored image names do not imply the image is available in a later turn. Model egress must already be enabled before any attachment is admitted. Chat is capped at 15 messages per organization per minute in addition to general API limits.

Verification uses synthetic browser fixtures and a stubbed model transport. It establishes request plumbing and UI behavior, not quality of a live model's reasoning or completed purchases.

## Voice shopping and console navigation — December 2026

The buyer console uses its bottom glass dock as primary navigation. A centered blue/white orb opens the full Ask ABI page directly; the top header retains only the profile menu and notification bell. Logout lives in the profile menu. The bell opens notification history with All/Unread, pagination and mark-read controls, without the earlier derived Needs attention section. Payment approval enforcement and notifications remain intact.

Ask ABI has a compact microphone/orb/speaker control and a separate keyboard button. Typing and existing bounded image/text attachments expand underneath it. Typed drafts and attachments survive a voice request and remain workspace-scoped. Page entry and typing expansion/collapse respect reduced motion; the dock and controls respect reduced transparency. Orb movement uses actual input/output audio metering when available, with a quiet idle fallback.

Voice uses OpenAI Realtime over WebRTC, with the authenticated, CSRF-protected `POST /v1/guardian/chat/voice/session` proxy exchanging a bounded SDP offer for an SDP answer. The server configures `gpt-realtime-2.1-mini`, `gpt-transcribe`, the Marin voice, bounded spoken output and one `ask_abi` function. Platform and BYO credentials never reach the browser. The existing per-workspace model opt-in and deployment switches remain required; custom non-OpenAI endpoints do not silently fall back to the platform credential. Starting voice requires a user gesture and browser microphone permission. Sound can be muted independently. Ending voice, changing workspace, leaving the page or hiding the tab releases media resources. Connections time out and sessions end after five minutes in the application. This application-side timer is not an account billing cap.

The browser sends voice function requests through the same selected-workspace chat API used for typing. That backend retains its existing tool allowlist, role checks and explicit payment-approval controls. Tool requests and verified backend replies use existing durable chat history. Live voice captions are transient; this release does not separately archive casual voice turns or raw microphone recordings. AI-generated speech is disclosed in the controls, and model settings disclose microphone transmission to OpenAI. Provider retention follows the connected OpenAI account’s settings and terms.

Public catalogue data now lives in `packages/common/src/browse-catalog.ts` and `rhamar-catalog.json`, imported by both the website and assistant search/detail/comparison tools. The 944 directory listings retain browse-only status, original source price qualifiers and unavailable stock/checkout boundaries. This does not enable merchant ordering, shipping, mainnet purchases or live RH Amar prices.

Verification includes authenticated HTTP tests for missing consent, viewer rejection, cross-workspace isolation, malformed offers, fixed provider configuration, safe error responses and session-rate limits; provider responses in these tests are mocked. Browser checks at 1440, 390 and 320 pixels use an actual Chromium test microphone stream with a mocked WebRTC provider. They verify control interactions, scoped tool requests, preservation of drafts/attachments, permission denial, provider failure and resource cleanup. These checks do not establish live OpenAI project access or a successful human voice conversation in Safari.
